import {
  getAuthAccessibilitySuite,
  getDefiAccessibilitySuite,
  getNotificationsAccessibilitySuite,
  getObservabilityAccessibilitySuite,
  getPortfolioAccessibilitySuite,
} from "./accessibility.suites";
import {
  AccessibilityAuthorizationError,
  AccessibilityVerificationError,
  simulateAsyncStatusTransition,
  verifyKeyboardAccessibilitySuite,
} from "./keyboard-async-status.verifier";

describe("Keyboard and async-status accessibility verification (#626)", () => {
  const authorizedObserver = {
    id: "op-1",
    role: "USER" as const,
    scopes: ["observability:read", "portfolio:write", "defi:execute", "notifications:write", "auth:sep10"],
  };

  it("normal path: validates keyboard focus order, shortcuts, and async completion across all 5 domain suites", () => {
    const suites = [
      getAuthAccessibilitySuite("reduce"),
      getPortfolioAccessibilitySuite(),
      getDefiAccessibilitySuite(),
      getNotificationsAccessibilitySuite(),
      getObservabilityAccessibilitySuite("reduce"),
    ];

    for (const suite of suites) {
      const check = verifyKeyboardAccessibilitySuite(suite);
      expect(check.valid).toBe(true);
      expect(check.shortcutCount).toBeGreaterThanOrEqual(3);

      const pending = simulateAsyncStatusTransition(suite.asyncStatus, "submitting", {
        actor: { id: "admin-1", role: "ADMIN" },
      });
      expect(pending.ariaBusy).toBe(true);
      expect(pending.activeFocusTarget).toBe(suite.asyncStatus.focusManagement.pendingFocusTarget);

      const done = simulateAsyncStatusTransition(suite.asyncStatus, "succeeded", {
        actor: { id: "admin-1", role: "ADMIN" },
      });
      expect(done.ariaBusy).toBe(false);
      expect(done.activeFocusTarget).toBe(suite.asyncStatus.focusManagement.completionFocusTarget);
    }
  });

  it("failure & rollback path: detects colliding shortcuts, routes errors to assertive live region, and rolls back on Escape abort", () => {
    const broken = getAuthAccessibilitySuite();
    broken.form.fields[0].keyboardShortcut = "Alt+P";
    broken.form.fields[1].keyboardShortcut = "Alt+P";
    expect(() => verifyKeyboardAccessibilitySuite(broken)).toThrow(AccessibilityVerificationError);

    const obs = getObservabilityAccessibilitySuite();
    const failed = simulateAsyncStatusTransition(obs.asyncStatus, "failed", { actor: authorizedObserver });
    expect(failed.politeness).toBe("assertive");
    expect(failed.activeFocusTarget).toBe(obs.asyncStatus.focusManagement.failureFocusTarget);

    const aborted = simulateAsyncStatusTransition(obs.asyncStatus, "aborted", { actor: authorizedObserver });
    expect(aborted.rolledBack).toBe(true);
    expect(aborted.activeFocusTarget).toBe(obs.asyncStatus.focusManagement.abortFocusTarget);
  });

  it("retry path: announces bounded retry attempts and rejects attempts beyond maxAttempts", () => {
    const obs = getObservabilityAccessibilitySuite();
    const retry = simulateAsyncStatusTransition(obs.asyncStatus, "retrying", {
      actor: authorizedObserver,
      attempt: 2,
    });
    expect(retry.ariaBusy).toBe(true);
    expect(retry.announcementText).toContain("attempt 2");

    expect(() =>
      simulateAsyncStatusTransition(obs.asyncStatus, "retrying", {
        actor: authorizedObserver,
        attempt: 99,
      }),
    ).toThrow(AccessibilityVerificationError);
  });

  it("authorization path: rejects missing required scope and focuses auth modal on unauthorized phase", () => {
    const obs = getObservabilityAccessibilitySuite();
    expect(() =>
      simulateAsyncStatusTransition(obs.asyncStatus, "submitting", {
        actor: { id: "u-no-scope", role: "USER", scopes: [] },
      }),
    ).toThrow(AccessibilityAuthorizationError);

    const unauthSnap = simulateAsyncStatusTransition(obs.asyncStatus, "unauthorized");
    expect(unauthSnap.politeness).toBe("assertive");
    expect(unauthSnap.activeFocusTarget).toBe(obs.asyncStatus.focusManagement.authFocusTarget);
  });
});
