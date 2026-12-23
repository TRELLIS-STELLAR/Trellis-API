import { UnauthorizedException } from "@nestjs/common";
import { SessionRevocationService } from "../../../session-revocation/session-revocation.service";
import { SecurityEventSessionInvalidationService } from "./security-event-session-invalidation.service";
import {
  SecuritySessionEvent,
  UnauthorizedSessionInvalidationError,
} from "./security-event-session-invalidation";

function makeSessionRevocation(): SessionRevocationService {
  const svc = new SessionRevocationService();
  svc.register({
    sessionId: "sess-1",
    userId: "user-1",
    token: "tok-1",
    createdAt: new Date(),
    lastActiveAt: new Date(),
  });
  svc.register({
    sessionId: "sess-2",
    userId: "user-1",
    token: "tok-2",
    createdAt: new Date(),
    lastActiveAt: new Date(),
  });
  svc.register({
    sessionId: "sess-other",
    userId: "user-2",
    token: "tok-other",
    createdAt: new Date(),
    lastActiveAt: new Date(),
  });
  return svc;
}

const baseEvent: SecuritySessionEvent = {
  eventId: "sec-evt-001",
  userId: "user-1",
  eventType: "PASSWORD_CHANGED",
  occurredAt: "2026-11-20T10:00:00Z",
  excludeSessionId: "sess-1",
};

describe("SecurityEventSessionInvalidationService (#613)", () => {
  it("revokes sessions in SessionRevocationService and preserves the excluded session", async () => {
    const sessions = makeSessionRevocation();
    const service = new SecurityEventSessionInvalidationService(sessions);

    const report = await service.invalidate(baseEvent);

    expect(report.status).toBe("INVALIDATED");
    expect(report.invalidatedSessionIds).toEqual(["sess-2"]);
    expect(report.preservedSessionIds).toEqual(["sess-1"]);
    expect(() => sessions.validateSession("sess-2")).toThrow(UnauthorizedException);
    expect(() => sessions.validateSession("sess-1")).not.toThrow();
    expect(() => sessions.validateSession("sess-other")).not.toThrow();
  });

  it("treats a replayed event id as already processed", async () => {
    const sessions = makeSessionRevocation();
    const service = new SecurityEventSessionInvalidationService(sessions);

    await service.invalidate(baseEvent);
    const replay = await service.invalidate(baseEvent);

    expect(replay.status).toBe("ALREADY_PROCESSED");
    expect(replay.invalidatedSessionIds).toEqual([]);
  });

  it("retries a transient revocation error and succeeds", async () => {
    const sessions = makeSessionRevocation();
    const service = new SecurityEventSessionInvalidationService(sessions);
    const original = sessions.revokeSession.bind(sessions);
    let failedOnce = false;
    jest
      .spyOn(sessions, "revokeSession")
      .mockImplementation((sessionId, reason) => {
        if (sessionId === "sess-2" && !failedOnce) {
          failedOnce = true;
          throw new Error("transient store timeout");
        }
        return original(sessionId, reason);
      });

    const report = await service.invalidate(baseEvent, {
      maxAttempts: 3,
      backoffMs: 0,
      sleep: async () => undefined,
    });

    expect(report.status).toBe("INVALIDATED");
    expect(report.invalidatedSessionIds).toEqual(["sess-2"]);
    expect(report.failedSessionIds).toEqual([]);
  });

  it("reports PARTIAL_FAILURE and leaves the event unprocessed when revocation keeps failing", async () => {
    const sessions = makeSessionRevocation();
    const service = new SecurityEventSessionInvalidationService(sessions);
    jest.spyOn(sessions, "revokeSession").mockImplementation((sessionId, reason) => {
      if (sessionId === "sess-2") throw new Error("store unavailable");
      return SessionRevocationService.prototype.revokeSession.call(
        sessions,
        sessionId,
        reason,
      );
    });

    const report = await service.invalidate(
      { ...baseEvent, excludeSessionId: undefined },
      { maxAttempts: 2, backoffMs: 0, sleep: async () => undefined },
    );

    expect(report.status).toBe("PARTIAL_FAILURE");
    expect(report.invalidatedSessionIds).toEqual(["sess-1"]);
    expect(report.failedSessionIds[0].sessionId).toBe("sess-2");
    expect(await service.createStore().isEventProcessed(baseEvent.eventId)).toBe(
      false,
    );
  });

  it("enforces actor authorization and rejects unauthorized events from the bus", async () => {
    const sessions = makeSessionRevocation();
    const service = new SecurityEventSessionInvalidationService(sessions);

    await expect(
      service.invalidate(baseEvent, { requireAuthorizedActor: true }),
    ).rejects.toBeInstanceOf(UnauthorizedSessionInvalidationError);

    await expect(
      service.invalidate(baseEvent, {
        actor: { id: "user-2", roles: ["USER"] },
        allowSelfServiceForUser: true,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedSessionInvalidationError);

    const result = await service.onSecurityEvent({
      ...baseEvent,
      eventId: "",
    });
    expect(result).toBeNull();
  });
});
