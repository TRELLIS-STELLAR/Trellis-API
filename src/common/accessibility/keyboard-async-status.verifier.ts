import type {
  AsyncStatusAccessibilityContract,
  AsyncStatusPhase,
} from "./accessibility.types";
import type { DomainAccessibilitySuite } from "./accessibility.suites";

export type AccessibilityActorRole = "USER" | "QA_AUDITOR" | "ADMIN";

export interface AccessibilityActor {
  id: string;
  role: AccessibilityActorRole;
  scopes?: string[];
}

export class AccessibilityVerificationError extends Error {
  readonly code = "ACCESSIBILITY_VERIFICATION_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "AccessibilityVerificationError";
  }
}

export class AccessibilityAuthorizationError extends Error {
  readonly code = "ACCESSIBILITY_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "AccessibilityAuthorizationError";
  }
}

export interface AsyncTransitionSnapshot {
  phase: AsyncStatusPhase;
  attempt: number;
  activeFocusTarget: string;
  politeness: "polite" | "assertive";
  ariaBusy: boolean;
  rolledBack: boolean;
  announcementText: string;
}

/**
 * Validates keyboard shortcut uniqueness, tab focus reachability, and
 * deterministic async-status ARIA transitions across domain suites (#626).
 */
export function verifyKeyboardAccessibilitySuite(suite: DomainAccessibilitySuite): {
  valid: true;
  shortcutCount: number;
  focusTargetsVerified: number;
} {
  const seenShortcuts = new Set<string>();
  for (const field of suite.form.fields) {
    if (field.keyboardShortcut) {
      const norm = field.keyboardShortcut.toLowerCase();
      if (seenShortcuts.has(norm)) {
        throw new AccessibilityVerificationError(
          `Duplicate keyboard shortcut "${field.keyboardShortcut}" in form "${suite.form.formId}"`,
        );
      }
      seenShortcuts.add(norm);
    }
  }

  const fieldNames = new Set(suite.form.fields.map((f) => f.field));
  if (!fieldNames.has(suite.form.initialFocusField)) {
    throw new AccessibilityVerificationError(
      `Form "${suite.form.formId}" initialFocusField "${suite.form.initialFocusField}" is not a declared field`,
    );
  }

  const asyncControls = suite.asyncStatus.keyboardControls;
  const controlShortcuts = [
    asyncControls.abortShortcut,
    asyncControls.retryShortcut,
    asyncControls.reauthShortcut,
  ].map((s) => s.toLowerCase());
  if (new Set(controlShortcuts).size !== controlShortcuts.length) {
    throw new AccessibilityVerificationError(
      `Async status "${suite.asyncStatus.operationId}" has colliding keyboard control shortcuts`,
    );
  }

  if (!suite.workflow.focusManagement.focusOrder.includes(suite.workflow.focusManagement.initialFocusTarget)) {
    throw new AccessibilityVerificationError(
      `Workflow "${suite.workflow.workflow}" initialFocusTarget is missing from focusOrder`,
    );
  }

  return {
    valid: true,
    shortcutCount: seenShortcuts.size + controlShortcuts.length,
    focusTargetsVerified: suite.workflow.focusManagement.focusOrder.length,
  };
}

/**
 * Simulates async-status lifecycle transitions (normal, failure, retry, abort/rollback,
 * and authorization challenge) and verifies focus + live-region invariants (#626).
 */
export function simulateAsyncStatusTransition(
  contract: AsyncStatusAccessibilityContract,
  targetPhase: AsyncStatusPhase,
  options: { actor?: AccessibilityActor; attempt?: number } = {},
): AsyncTransitionSnapshot {
  const attempt = options.attempt ?? 1;
  const maxAttempts = contract.retryState?.maxAttempts ?? 1;

  if (contract.authorizationState?.authRequired) {
    const scope = contract.authorizationState.authScope;
    const actor = options.actor;
    if (targetPhase !== "unauthorized") {
      if (!actor || (scope && actor.role === "USER" && !(actor.scopes ?? []).includes(scope))) {
        throw new AccessibilityAuthorizationError(
          `Missing required scope "${scope ?? "authenticated"}" for operation "${contract.operationId}"`,
        );
      }
    }
  }

  if (targetPhase === "retrying") {
    if (!contract.retryState?.retryable) {
      throw new AccessibilityVerificationError(`Operation "${contract.operationId}" is not retryable`);
    }
    if (attempt > maxAttempts) {
      throw new AccessibilityVerificationError(
        `Retry attempt ${attempt} exceeds maxAttempts (${maxAttempts}) for "${contract.operationId}"`,
      );
    }
  }

  switch (targetPhase) {
    case "submitting":
    case "polling":
      return {
        phase: targetPhase,
        attempt,
        activeFocusTarget: contract.focusManagement.pendingFocusTarget,
        politeness: "polite",
        ariaBusy: true,
        rolledBack: false,
        announcementText: `${contract.operationLabel} in progress.`,
      };
    case "retrying":
      return {
        phase: "retrying",
        attempt,
        activeFocusTarget: contract.focusManagement.pendingFocusTarget,
        politeness: "polite",
        ariaBusy: true,
        rolledBack: false,
        announcementText: `Retrying ${contract.operationLabel} (attempt ${attempt} of ${maxAttempts}).`,
      };
    case "succeeded":
      return {
        phase: "succeeded",
        attempt,
        activeFocusTarget: contract.focusManagement.completionFocusTarget,
        politeness: "polite",
        ariaBusy: false,
        rolledBack: false,
        announcementText: `${contract.operationLabel} completed.`,
      };
    case "failed":
    case "timeout":
      return {
        phase: targetPhase,
        attempt,
        activeFocusTarget: contract.focusManagement.failureFocusTarget,
        politeness: "assertive",
        ariaBusy: false,
        rolledBack: false,
        announcementText: `${contract.operationLabel} failed. Press ${contract.keyboardControls.retryShortcut} to retry.`,
      };
    case "unauthorized":
      return {
        phase: "unauthorized",
        attempt,
        activeFocusTarget: contract.focusManagement.authFocusTarget,
        politeness: "assertive",
        ariaBusy: false,
        rolledBack: false,
        announcementText: `Authorization required. Press ${contract.keyboardControls.reauthShortcut} to re-authenticate.`,
      };
    case "aborted":
      return {
        phase: "aborted",
        attempt,
        activeFocusTarget: contract.focusManagement.abortFocusTarget,
        politeness: "polite",
        ariaBusy: false,
        rolledBack: contract.rollbackOnAbort,
        announcementText: `${contract.operationLabel} aborted.`,
      };
    default:
      return {
        phase: "idle",
        attempt: 0,
        activeFocusTarget: contract.focusManagement.pendingFocusTarget,
        politeness: "polite",
        ariaBusy: false,
        rolledBack: false,
        announcementText: `${contract.operationLabel} idle.`,
      };
  }
}
