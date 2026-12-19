import { BadRequestException, ForbiddenException } from "../errors/app.exception";
import { Role } from "../guard/roles.enum";
import { DeadLetterInspector } from "./dead-letter-inspector";

describe("DeadLetterInspector (#597)", () => {
  it("inspects and safely retries eligible DLQ items while blocking duplicates and unauthorized callers", () => {
    const dlq = new DeadLetterInspector();
    dlq.record({
      id: "dlq-1",
      queue: "settlements",
      payloadSummary: "tx:abc",
      failureReason: "RPC 503",
      attempts: 1,
      maxAttempts: 3,
      replayed: false,
    });

    expect(() => dlq.inspect([Role.USER])).toThrow(ForbiddenException);
    expect(dlq.inspect([Role.ADMIN], "settlements")).toHaveLength(1);

    const retried = dlq.retrySafely([Role.ADMIN], "dlq-1", () => {});
    expect(retried.replayed).toBe(true);
    expect(retried.attempts).toBe(2);

    expect(() => dlq.retrySafely([Role.ADMIN], "dlq-1", () => {})).toThrow(
      BadRequestException,
    );
  });
});
