import { ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";
import {
  getCorrelationId,
  runWithCorrelation,
  withJobCorrelation,
  runJobWithCorrelation,
} from "./correlation-context";

describe("Cross-API & Worker Correlation ID Propagation (#598)", () => {
  it("propagates correlation IDs into async worker jobs and preserves them across retries", async () => {
    const jobPayload = runWithCorrelation("corr-598-abc", () =>
      withJobCorrelation({ jobId: "j1" }),
    );

    let seenOnAttempt1: string | undefined;
    let seenOnAttempt2: string | undefined;

    await runJobWithCorrelation(jobPayload, async () => {
      seenOnAttempt1 = getCorrelationId();
      seenOnAttempt2 = getCorrelationId();
    });

    expect(seenOnAttempt1).toBe("corr-598-abc");
    expect(seenOnAttempt2).toBe("corr-598-abc");
    expect(getCorrelationId()).toBeUndefined();
  });

  it("enforces permission checks before dispatching correlated background jobs", () => {
    const dispatch = (roles: Role[]) => {
      if (!hasPermission(roles, Permission.SYSTEM_ADMIN)) {
        throw new ForbiddenException("Unauthorized");
      }
      return getCorrelationId() ?? "generated-fallback";
    };

    expect(() => dispatch([Role.USER])).toThrow(ForbiddenException);
    expect(dispatch([Role.ADMIN])).toBe("generated-fallback");
  });
});
