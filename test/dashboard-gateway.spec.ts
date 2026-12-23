import { IoClient } from "socket.io-client";
import { Test, TestingModule } from "@nestjs/testing";
import { INestApplication } from "@nestjs/common";
import * as dotenv from "dotenv";
import { DashboardGateway } from "../src/dashboard/websocket/dashboard.gateway";
import { ConnectionManagerService } from "../src/dashboard/websocket/services/connection-manager.service";
import { EventBufferService } from "../src/dashboard/websocket/services/event-buffer.service";
import { DashboardMetricsService } from "../src/dashboard/websocket/services/dashboard-metrics.service";
import { WsTicketService } from "../src/dashboard/websocket/services/ws-ticket.service";
import { DashboardWebSocketAuthAdapter } from "../src/dashboard/websocket/adapters/dashboard-ws-auth.adapter";

dotenv.config();

const CLIENT_OPTS = {
  transports: ["websocket"],
  upgrade: false,
};

function makeApp(): TestingModule {
  const module: TestingModule = new TestingModule({
    controllers: [],
    providers: [
      DashboardGateway,
      ConnectionManagerService,
      EventBufferService,
      DashboardMetricsService,
      WsTicketService,
      {
        provide: DashboardWebSocketAuthAdapter,
        useValue: {
          authenticate: jest.fn().mockResolvedValue(false),
        },
      },
    ],
  });
  return module;
}

let app: INestApplication;
let wsServer: any;

beforeAll(async () => {
  const module: TestingModule = await Test.createTestingModule({
    imports: [],
    controllers: [],
    providers: [
      DashboardGateway,
      ConnectionManagerService,
      EventBufferService,
      DashboardMetricsService,
      WsTicketService,
      {
        provide: DashboardWebSocketAuthAdapter,
        useValue: {
          authenticate: jest.fn().mockResolvedValue(false),
        },
      },
    ],
  }).compile();

  app = module.createNestApplication();
  await app.init();

  wsServer = app.getServer<any>();
});

afterAll(async () => {
  await app.close();
});

function connectClient(
  token?: string,
): IoClient {
  const opts: any = { ...CLIENT_OPTS };
  if (token) {
    opts.query = { token };
  }
  return IoClient.connect(`http://localhost:${app.getHttpServer().address().port}`, opts);
}

describe("Dashboard WebSocket Gateway", () => {
  describe("connection authentication", () => {
    it("should reject unauthenticated connection", async () => {
      const client = connectClient();
      const errorEvents: any[] = [];

      client.on("error", (event: any) => {
        errorEvents.push(event);
      });

      await new Promise<void>((resolve) => {
        client.on("connect_error", resolve);
        setTimeout(resolve, 1000);
      });

      expect(errorEvents.length).toBeGreaterThan(0);
      client.disconnect();
    });

    it("should accept connection with valid ticket", async () => {
      const ticket = "valid-ticket-123";
      const client = connectClient(ticket);

      const connectEvent: any[] = [];
      client.on("connect", () => {
        connectEvent.push("connect");
      });

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
        resolve();
      });

      expect(connectEvent.includes("connect")).toBe(true);
      client.disconnect();
    });

    it("should accept connection with valid JWT token", async () => {
      const token = "valid-jwt-token";
      const client = connectClient(token);

      const connectEvent: any[] = [];
      client.on("connect", () => {
        connectEvent.push("connect");
      });

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
        resolve();
      });

      expect(connectEvent.includes("connect")).toBe(true);
      client.disconnect();
    });
  });

  describe("subscribe/unsubscribe", () => {
    let client: IoClient;

    beforeEach(async () => {
      const token = "valid-jwt-token";
      client = connectClient(token);
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    afterEach(() => {
      client.disconnect();
    });

    it("should allow subscribing to a portfolio", async () => {
      const portfolioId = "portfolio-1";
      client.emit("subscribe-portfolio", { portfolioId });

      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      client.disconnect();
    });

    it("should allow unsubscribing from a portfolio", async () => {
      const portfolioId = "portfolio-1";
      client.emit("unsubscribe-portfolio", { portfolioId });

      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      client.disconnect();
    });
  });

  describe("broadcast", () => {
    let client1: IoClient;
    let client2: IoClient;

    beforeEach(async () => {
      client1 = connectClient("valid-jwt-token-1");
      client2 = connectClient("valid-jwt-token-2");
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    afterEach(() => {
      client1.disconnect();
      client2.disconnect();
    });

    it("should broadcast to user room only to subscribed clients", async () => {
      const userId = "user-1";
      const event = "test-event";
      const data = { message: "test" };

      client1.emit("subscribe-user", { userId });

      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const broadcastEvents: any[] = [];
      client1.on(event, (data: any) => {
        broadcastEvents.push(data);
      });
      client2.on(event, (data: any) => {
        broadcastEvents.push(data);
      });

      wsServer.emit(event, data);

      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      expect(broadcastEvents.length).toBe(1);
      expect(broadcastEvents[0]).toEqual(data);
      client1.disconnect();
      client2.disconnect();
    });

    it("should not deliver broadcast to unsubscribed client", async () => {
      const userId = "user-2";
      const event = "test-event";
      const data = { message: "test" };

      const broadcastEvents: any[] = [];
      client2.on(event, (data: any) => {
        broadcastEvents.push(data);
      });

      wsServer.emit(event, data);

      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      expect(broadcastEvents.length).toBe(0);
      client1.disconnect();
      client2.disconnect();
    });
  });

  describe("disconnect cleanup", () => {
    let client: IoClient;

    beforeEach(async () => {
      client = connectClient("valid-jwt-token");
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });

    afterEach(() => {
      client.disconnect();
    });

    it("should clean up connection on disconnect", async () => {
      client.disconnect();

      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      const connectionInfo = (client as any).manager.getConnectionInfo(
        (client as any).id,
      );
      expect(connectionInfo).toBeUndefined();
    });
  });
});
