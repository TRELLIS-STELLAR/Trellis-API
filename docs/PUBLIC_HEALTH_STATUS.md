# Dependency-aware public health status

`computePublicHealth` (`src/dependency-health/public-health-status.ts`) reduces dependency states to `ok | degraded | down`.

- Any critical dependency down -> `down` (HTTP 503); only optional ones down -> `degraded` (HTTP 200).
- The public view lists failing dependency names only; probe details stay on the authenticated endpoint.
- Recovery: status is recomputed on every call from current probe results, so no rollback is needed.
