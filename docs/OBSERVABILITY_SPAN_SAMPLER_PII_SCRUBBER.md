# Observability Trace Span Sampler with PII Attribute Scrubber (#517)

## Overview
`SpanSamplerScrubberService` (`src/observability/span-sampler-scrubber.service.ts`) provides deterministic trace-level span sampling with deep recursive PII attribute scrubbing and resilient batch export.

## Sampling Rules
1. **Error Override**: Spans with `status === "ERROR"` are always sampled when `alwaysSampleErrors` is enabled.
2. **Latency Override**: Spans with `durationMs >= slowThresholdMs` are always sampled.
3. **Priority & Route/Service Overrides**: High-priority spans are always sampled; otherwise `routeSampleRates`, `serviceSampleRates`, `lowPrioritySampleRate`, or `defaultSampleRate` apply using a deterministic SHA-256 hash bucket over `traceId` so all spans in a trace share the same head-sampling decision.

## PII Scrubbing & Fail-Closed Guarantee
- **Mandatory Hard-PII Keys**: Keys matching `password`, `secret`, `private_key`, `stellar_secret`, `authorization`, `cookie`, `api_key`, `token`, `ssn`, `credit_card`, `email`, `phone` (including dotted suffixes like `user.email` or `http.request.header.authorization`) are always redacted to `[REDACTED]`.
- **Inline Value Patterns**: Scrubs emails, Bearer/JWT tokens, Stellar secret seeds (`S[A-Z2-7]{55}`), EVM 64-hex private keys, SSNs, credit cards, and sensitive URL query parameters.
- **Fail-Closed**: If any custom scrubber hook throws, the attribute value is replaced with `[SCRUB_ERROR_REDACTED]` instead of emitting raw data. Circular references and excessive depth/length are safely truncated.

## Authorization & Recovery / Rollback
- Policy mutations (`updatePolicy`, `rollbackPolicy`, `setCustomValueHook`) and `drainDeadLetters` require `observability:admin` scope.
- Every `updatePolicy` snapshots the prior version; `rollbackPolicy(actor)` atomically restores the previous known-good policy.
- Transient exporter errors retry up to `maxExportRetries`; persistent failures buffer scrubbed spans in a bounded dead-letter ring buffer (`maxDeadLetterSize`) without blocking application requests.

## Contract Compatibility
Additive service exported from `ObservabilityModule`. Existing `TracingInterceptor`, `TelemetryService`, and `TelemetryRedactionService` contracts remain unchanged.
