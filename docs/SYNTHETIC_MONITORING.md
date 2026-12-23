# Synthetic Monitoring for Critical Journeys (#621)

## Overview

The synthetic monitoring subsystem (`src/monitoring/synthetic/`) provides a pluggable, non-mutating probe runner (`SyntheticMonitorRunner`) and canonical critical API journey definitions (`createCriticalJourneys`) with SLO latency budgets, bounded retries, structured alerting, per-journey circuit breakers, and operator kill-switch rollback.

It complements the existing `src/monitoring/synthetic-journey/` and `src/synthetic-monitoring/` modules without modifying any HTTP routes, DTOs, or OpenAPI contracts.

---

## Critical Journeys Covered

| Journey ID | Steps | SLO Budget | Purpose |
| --- | --- | --- | --- |
| `health-readiness` | `GET /health`, `GET /health/ready` | 650ms total (250ms / 400ms) | Verifies API liveness and downstream dependency readiness |
| `auth-access-control` | Missing token (401/403), malformed token (401/403), valid user token (200), non-admin `/cache/stats` (401/403) | 1,200ms total | Fails closed on `AUTH_BYPASS_DETECTED` or `PRIVILEGE_ESCALATION_DETECTED` |
| `core-portfolio-read` | `GET /api/v1/portfolios?limit=10`, `GET /api/v1/assets?limit=10` | 1,200ms total (600ms / 600ms) | Verifies core authenticated read queries meet latency SLOs |
| `payment-preflight-guard` | `POST /api/v1/payments` with invalid `Idempotency-Key` (expects 400) | 500ms total | Confirms validation/idempotency guard rejects malformed requests prior to mutation |

---

## Operational Execution Paths

1. **Normal Path**: All journeys execute sequentially via `SyntheticProbeClient`, pass status assertions within step and journey SLO budgets, keep circuit breakers `closed`, and emit zero alerts.
2. **Failure Path**: Hard `5xx` or unexpected status responses mark the failing step `FAILED`, mark downstream steps `SKIPPED`, emit a structured `critical` `SyntheticAlertEvent` with remediation guidance, and increment `consecutiveFailures`. Latency breaches above `sloLatencyMs` mark the journey `DEGRADED` and emit a `warning` alert.
3. **Retry Path**: Retryable steps encountering transient failures (`429`, `500`, `502`, `503`, `504`, `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`) retry up to `maxRetries` using capped exponential backoff (`min(maxBackoffMs, baseBackoffMs * 2^(attempt - 1))`). Non-retryable contract or security failures (`AUTH_BYPASS_DETECTED`, `PRIVILEGE_ESCALATION_DETECTED`, `VALIDATION_BYPASS_DETECTED`) fail immediately on attempt 1.
4. **Authorization Path**:
   - The `auth-access-control` journey continuously verifies that protected endpoints deny unauthenticated, malformed, and under-privileged callers.
   - Operator management actions (`disableJourney`, `enableJourney`, `resetCircuitBreaker`) require `ADMIN`, `MAINTAINER`, or `SRE` roles and reject unauthorized callers with `403 ForbiddenException`.

---

## Edge Cases, Circuit Breaker, and Rollback Behavior

- **Automatic Circuit Breaker**: After `maxConsecutiveFailures` consecutive failed runs, the per-journey breaker opens (`SKIPPED_CIRCUIT_OPEN`), suppressing downstream probe traffic for `circuitCooldownMs` so synthetic checks cannot amplify an active incident. After cooldown elapses, the next run probes in `half_open` state and closes on success or re-opens on failure.
- **Operator Kill-Switch Rollback**: Operators can disable a noisy or faulty synthetic journey via `disableJourney(journeyId, actor, reason)`, immediately returning `SKIPPED_DISABLED` with zero downstream calls, and re-enable or reset breakers once remediated.
- **Alert Sink Isolation**: Exceptions thrown by `onAlert` webhooks/sinks are logged and contained so monitoring telemetry never crashes the runner.
- **Non-Mutating Probes**: All canonical journeys are read-only or rejected at the preflight validation boundary; no database rollback is required after probe failures.

---

## Verification

```bash
npm test -- --runInBand src/monitoring/synthetic/synthetic-monitor.runner.spec.ts
```
