import { BadRequestException, ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";

export interface DeadLetterEntry {
  id: string;
  queue: string;
  payloadSummary: string;
  failureReason: string;
  attempts: number;
  maxAttempts: number;
  replayed: boolean;
}

export class DeadLetterInspector {
  private readonly entries = new Map<string, DeadLetterEntry>();

  record(entry: DeadLetterEntry) {
    this.entries.set(entry.id, { ...entry });
  }

  inspect(roles: Role[], queueFilter?: string): DeadLetterEntry[] {
    if (!hasPermission(roles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
    }
    return Array.from(this.entries.values()).filter(
      (e) => !queueFilter || e.queue === queueFilter,
    );
  }

  retrySafely(
    roles: Role[],
    id: string,
    handler: (entry: DeadLetterEntry) => void,
  ): DeadLetterEntry {
    if (!hasPermission(roles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
    }
    const entry = this.entries.get(id);
    if (!entry) {
      throw new BadRequestException(`Dead-letter entry ${id} not found`);
    }
    if (entry.replayed) {
      throw new BadRequestException(`Dead-letter entry ${id} already replayed`);
    }
    if (entry.attempts >= entry.maxAttempts) {
      throw new BadRequestException(`Dead-letter entry ${id} exceeded maxAttempts`);
    }

    entry.attempts += 1;
    handler(entry);
    entry.replayed = true;
    return { ...entry };
  }
}
