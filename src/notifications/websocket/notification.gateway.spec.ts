import { JwtService } from "@nestjs/jwt";
import { WsException } from "@nestjs/websockets";
import { Server, Socket } from "socket.io";
import { Notification } from "../entities/notification.entity";
import { NotificationGateway } from "./notification.gateway";

describe("NotificationGateway", () => {
  let gateway: NotificationGateway;
  let verify: jest.Mock;
  let roomEmit: jest.Mock;
  let to: jest.Mock;

  const socket = (id: string, token?: string) =>
    ({
      id,
      handshake: { headers: {}, auth: token ? { token } : {}, query: {} },
      join: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
    }) as unknown as Socket;

  beforeEach(() => {
    verify = jest.fn((token: string) => ({ sub: token }));
    roomEmit = jest.fn();
    to = jest.fn().mockReturnValue({ emit: roomEmit });
    gateway = new NotificationGateway({ verify } as unknown as JwtService);
    gateway.server = { to, emit: jest.fn() } as unknown as Server;
  });

  it("rejects connections without a token", async () => {
    const client = socket("socket-1");
    await gateway.handleConnection(client);
    expect(verify).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ code: "AUTH_REQUIRED" }),
    );
    expect(client.disconnect).toHaveBeenCalledWith(true);
    expect(client.join).not.toHaveBeenCalled();
  });

  it("rejects invalid tokens and tokens without a user ID", async () => {
    verify.mockImplementationOnce(() => {
      throw new Error("invalid signature");
    });
    const invalid = socket("socket-1", "invalid");
    await gateway.handleConnection(invalid);
    expect(invalid.emit).toHaveBeenCalledWith(
      "error",
      expect.objectContaining({ code: "AUTH_FAILED" }),
    );
    expect(invalid.disconnect).toHaveBeenCalledWith(true);

    verify.mockReturnValueOnce({});
    const missingUser = socket("socket-2", "missing-user");
    await gateway.handleConnection(missingUser);
    expect(missingUser.disconnect).toHaveBeenCalledWith(true);
    expect(gateway.getTotalConnectionCount()).toBe(0);
  });

  it("joins only the authenticated user room and acknowledges the connection", async () => {
    const client = socket("socket-1", "alice");
    await gateway.handleConnection(client);
    expect(verify).toHaveBeenCalledWith("alice");
    expect(client.join).toHaveBeenCalledTimes(1);
    expect(client.join).toHaveBeenCalledWith("user:alice");
    expect(client.emit).toHaveBeenCalledWith(
      "connected",
      expect.objectContaining({
        clientId: "socket-1",
        heartbeatInterval: 30000,
      }),
    );
    expect(gateway.getUserConnectionCount("alice")).toBe(1);
  });

  it("routes notification events to the intended user room only", async () => {
    const alice = socket("alice-socket", "alice");
    const bob = socket("bob-socket", "bob");
    const rooms = new Map<string, Socket[]>();
    for (const client of [alice, bob]) {
      (client.join as jest.Mock).mockImplementation((room: string) => {
        rooms.set(room, [...(rooms.get(room) || []), client]);
      });
    }
    to.mockImplementation((room: string) => ({
      emit: (event: string, payload: unknown) => {
        roomEmit(event, payload);
        for (const client of rooms.get(room) || []) client.emit(event, payload);
      },
    }));
    await gateway.handleConnection(alice);
    await gateway.handleConnection(bob);

    gateway.handleNewNotification({
      userId: "alice",
      notification: {
        id: "notification-1",
        title: "Hello",
        body: "World",
        category: "system",
        priority: "normal",
        primaryChannel: "in_app",
        referenceId: null,
        referenceType: null,
        createdAt: new Date("2026-01-01"),
      } as Notification,
    });
    gateway.handleReadEvent({
      userId: "alice",
      notificationId: "notification-1",
    });
    gateway.handleUnreadCountUpdate({
      userId: "alice",
      total: 1,
      byCategory: { system: 1 },
    });

    expect(to).toHaveBeenCalledTimes(3);
    expect(to).toHaveBeenCalledWith("user:alice");
    expect(to).not.toHaveBeenCalledWith("user:bob");
    expect(gateway.server.emit).not.toHaveBeenCalled();
    expect(roomEmit).toHaveBeenCalledWith(
      "notification.new",
      expect.objectContaining({ id: "notification-1" }),
    );
    expect(roomEmit).toHaveBeenCalledWith("notification.read", {
      notificationId: "notification-1",
    });
    expect(roomEmit).toHaveBeenCalledWith(
      "notification.unread_count",
      expect.objectContaining({ total: 1 }),
    );
    expect(alice.emit).toHaveBeenCalledWith(
      "notification.new",
      expect.objectContaining({ id: "notification-1" }),
    );
    expect(bob.emit).not.toHaveBeenCalledWith(
      "notification.new",
      expect.anything(),
    );
  });

  it("removes a disconnected socket and rejoins the room after reconnect", async () => {
    const first = socket("socket-1", "alice");
    const second = socket("socket-2", "alice");
    await gateway.handleConnection(first);
    await gateway.handleConnection(second);
    expect(gateway.getUserConnectionCount("alice")).toBe(2);

    await gateway.handleDisconnect(first);
    expect(gateway.getUserConnectionCount("alice")).toBe(1);
    await gateway.handleDisconnect(second);
    expect(gateway.getUserConnectionCount("alice")).toBe(0);

    const reconnected = socket("socket-3", "alice");
    await gateway.handleConnection(reconnected);
    expect(reconnected.join).toHaveBeenCalledWith("user:alice");
    expect(gateway.getTotalConnectionCount()).toBe(1);
  });

  it("rejects notification actions from unauthenticated clients", async () => {
    await expect(
      gateway.handleMarkRead(socket("anonymous"), { notificationIds: ["n1"] }),
    ).rejects.toBeInstanceOf(WsException);
    await expect(
      gateway.handleMarkUnread(socket("anonymous"), {
        notificationIds: ["n1"],
      }),
    ).rejects.toBeInstanceOf(WsException);
    expect(to).not.toHaveBeenCalled();
  });
});
