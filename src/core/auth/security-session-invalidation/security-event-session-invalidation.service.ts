import { Injectable, Logger } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { SessionRevocationService } from "../../../session-revocation/session-revocation.service";
import {
  InvalidSecurityEventError,
  SECURITY_SESSION_EVENT,
  SecuritySessionEvent,
  SecuritySessionInvalidationOptions,
  SecuritySessionInvalidationReport,
  SessionInvalidationStore,
  SessionRecord,
  UnauthorizedSessionInvalidationError,
  invalidateSessionsForSecurityEvent,
} from "./security-event-session-invalidation";

/**
 * Nest integration for security-event session invalidation (#613).
 *
 * Bridges the pure invalidation state machine to the live
 * {@link SessionRevocationService} session store and to the event bus. Auth
 * flows emit {@link SECURITY_SESSION_EVENT}; this service listens and revokes
 * the affected sessions idempotently. Failures are logged and never propagate
 * back into the auth flow that triggered them.
 *
 * Idempotency: processed event ids are kept in memory for the life of the
 * process so a redelivered event cannot revoke a session twice or rewrite
 * audit metadata. A durable store can replace this map without changing the
 * contract.
 */
@Injectable()
export class SecurityEventSessionInvalidationService {
  private readonly logger = new Logger(
    SecurityEventSessionInvalidationService.name,
  );
  private readonly processedEvents = new Map<string, string>();

  constructor(private readonly sessionRevocation: SessionRevocationService) {}

  /** Event-bus entry point. Never throws into the emitter. */
  @OnEvent(SECURITY_SESSION_EVENT)
  async onSecurityEvent(
    event: SecuritySessionEvent,
  ): Promise<SecuritySessionInvalidationReport | null> {
    try {
      return await this.invalidate(event);
    } catch (error) {
      if (
        error instanceof InvalidSecurityEventError ||
        error instanceof UnauthorizedSessionInvalidationError
      ) {
        this.logger.warn(
          `Rejected security session invalidation event: ${error.message}`,
        );
        return null;
      }
      this.logger.error(
        `Security session invalidation failed for event ${event?.eventId}: ${
          (error as Error)?.message ?? error
        }`,
      );
      return null;
    }
  }

  /**
   * Invalidate sessions for one security event with an explicit options bag
   * (authorization, retry and clock controls).
   */
  async invalidate(
    event: SecuritySessionEvent,
    options: SecuritySessionInvalidationOptions = {},
  ): Promise<SecuritySessionInvalidationReport> {
    const store = this.createStore();
    return invalidateSessionsForSecurityEvent(event, store, options);
  }

  /** SessionInvalidationStore backed by SessionRevocationService. */
  createStore(): SessionInvalidationStore {
    const sessionRevocation = this.sessionRevocation;
    const processedEvents = this.processedEvents;
    return {
      async listActiveSessions(userId: string): Promise<SessionRecord[]> {
        return sessionRevocation.listUserSessions(userId).map((session) => ({
          sessionId: session.sessionId,
          userId: session.userId,
          active: true,
          createdAt: new Date(session.createdAt).toISOString(),
        }));
      },
      async revokeSession(sessionId, metadata): Promise<void> {
        // revokeSession is idempotent: a retry after a partial failure sees the
        // session already gone and treats it as revoked.
        sessionRevocation.revokeSession(
          sessionId,
          `${metadata.eventType}${
            metadata.reason ? `: ${metadata.reason}` : ""
          }`,
        );
      },
      async isEventProcessed(eventId: string): Promise<boolean> {
        return processedEvents.has(eventId);
      },
      async markEventProcessed(
        eventId: string,
        processedAt: string,
      ): Promise<void> {
        processedEvents.set(eventId, processedAt);
      },
    };
  }
}
