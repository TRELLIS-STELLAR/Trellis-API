import { Injectable, Logger } from '@nestjs/common';

/**
 * Security-event session invalidation service.
 * Issue #555 - Invalidates sessions on security events.
 */
@Injectable()
export class SessionInvalidationService {
  private readonly logger = new Logger(SessionInvalidationService.name);
  private readonly invalidatedSessions = new Set<string>();

  /**
   * Invalidate a session in response to a security event.
   */
  async invalidateSession(sessionId: string, reason: string): Promise<void> {
    this.invalidatedSessions.add(sessionId);
    this.logger.warn(`Session invalidated: ${sessionId}, reason: ${reason}`);
  }

  /**
   * Check if a session has been invalidated.
   */
  isSessionInvalidated(sessionId: string): boolean {
    return this.invalidatedSessions.has(sessionId);
  }

  /**
   * Invalidate all sessions for a user.
   */
  async invalidateUserSessions(userId: string, sessionIds: string[]): Promise<number> {
    let count = 0;
    for (const sessionId of sessionIds) {
      this.invalidatedSessions.add(sessionId);
      count++;
    }
    
    this.logger.warn(`Invalidated ${count} sessions for user: ${userId}`);
    return count;
  }
}
