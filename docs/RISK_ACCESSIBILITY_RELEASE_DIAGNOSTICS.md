# Explainable Action Risk, Keyboard/Async Accessibility, Release Readiness & Contributor Setup

## 1. Explainable Action Risk Scoring (#628)
- **Module**: `src/investment/risk-management/explainable-action-risk.service.ts` (`ExplainableActionRiskService`)
- **Behavior**: Produces versioned `0..100` risk scores with ordered factor contributions, threshold violations, `shouldBlock` decisions, idempotent evaluation caching, transient signal fetch retries, and authorized `RISK_OFFICER`/`ADMIN` override grant & rollback.

## 2. Keyboard and Async-Status Accessibility Verification (#626)
- **Module**: `src/common/accessibility/keyboard-async-status.verifier.ts`
- **Behavior**: Verifies unique keyboard shortcuts, focus-order reachability, `aria-busy` transitions, `polite` vs `assertive` live-region announcements, bounded retry announcements, Escape-abort rollback, and authorization-scope focus routing across all 5 domain accessibility suites.

## 3. Release Readiness Gate Coordinator (#629)
- **Module**: `src/common/release/release-readiness-coordinator.ts` (`ReleaseReadinessCoordinator`)
- **Behavior**: Integrates `evaluateReleaseGate` with live retryable `executeSmokeTestsWithRetry` preflight probes, idempotent `releaseId` run caching, `RELEASE_MANAGER`/`ADMIN`/`CI` authorization, and emergency sign-off revocation (`revokeSignOff`).

## 4. Contributor Setup Diagnostics Workflow (#627)
- **Module**: `src/diagnostics/contributor-setup-workflow.ts` (`runContributorSetupDiagnostics`)
- **Behavior**: Extends `runContributorChecks` (read-only, non-mutating) with `.env` vs `.env.example` key parity checks, retryable local database probing, secret-value redaction (`[REDACTED]`), and role authorization.
