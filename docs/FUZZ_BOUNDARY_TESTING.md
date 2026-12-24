# Fuzz Testing for Malformed Boundary Inputs (#620)

## Overview

The boundary fuzz suite (`src/testing/fuzz/malformed-boundary-inputs.fuzz.spec.ts`) exercises Trellis-API input parsers, validation pipes, sanitizers, financial amount parsers, correlation resolvers, and capability-token codecs against deterministic, seed-reproducible malformed inputs.

All fuzz generators live in `src/testing/fuzz/boundary-input-fuzz.generators.ts` and are backed by the zero-dependency `mulberry32` PRNG from `src/testing/property-test-harness.ts`.

---

## Reproducible Seed Execution

By default, the suite runs with deterministic seed `DEFAULT_FUZZ_SEED` (`0x620f0221`), ensuring identical test cases on every CI run. To explore additional input spaces or reproduce a failing seed:

```bash
# Default deterministic seed
npm test -- --runInBand src/testing/fuzz/malformed-boundary-inputs.fuzz.spec.ts

# Custom seed for extended exploration or reproducing a failure
FUZZ_SEED=987654321 npm test -- --runInBand src/testing/fuzz/malformed-boundary-inputs.fuzz.spec.ts
```

---

## Covered Input Classes & Boundary Surfaces

| Boundary Surface | Component | Malformed Input Classes Fuzzed |
| --- | --- | --- |
| Keyset pagination | `CursorPaginationService` | Empty strings, >512-byte cursors, non-base64url characters, malformed JSON, wrong version, non-canonical ISO timestamps, invalid UUIDs, `__proto__` payloads, null bytes |
| Payload & query limits | `InputLimitsPipe`, `validatePayloadLimits`, `validateQueryParamsCardinality` | Deep JSON nesting (> `maxDepth`), wide objects (> `maxObjectKeys`), oversized strings (> `maxStringLength`), high-cardinality query maps |
| XSS & prototype safety | `sanitizeXssString`, `sanitizeValueDeep`, `IdempotencyService.hashRequest` | `<script>` tags, null bytes (`\u0000`), lone UTF-16 surrogates (`\ud800`, `\udfff`), bidi overrides (`\u202e`), CRLF injections, `__proto__` / `constructor` / `prototype` keys |
| Request correlation | `normalizeCorrelationId`, `resolveInboundCorrelationId` | Oversized headers (> 64 chars), control characters, whitespace, null bytes, non-ASCII characters |
| Stellar addresses & amounts | `StrKey`, `validateDecimalStroopAmount` | Wrong StrKey prefix, corrupted CRC16 checksum, truncated/overlong keys, lowercase contract IDs, negative/zero amounts, `NaN`/`Infinity`/`MAX_SAFE_INTEGER`, >7 decimal places, int64 stroop overflow |
| Capability tokens (auth) | `decodeCapabilityToken`, `encodeCapabilityToken`, `buildKeyRing` | Empty/null/numeric values, >1024-byte tokens, wrong prefix, truncated segments, non-JSON claims, missing/empty claims, `exp <= iat`, foreign signing keys (`UNKNOWN_KEY`), tampered HMAC signatures (`BAD_SIGNATURE`) |

---

## Operational Paths Verified

1. **Normal Path**: Seeded valid cursors, correlation IDs, positive 7-decimal stroop amounts, idempotency keys, Stellar Ed25519 public keys, and bounded payloads round-trip without error.
2. **Failure Path**: Malformed inputs fail deterministically with typed `BadRequestException` or structured `{ ok: false }` / `{ valid: false }` rejections without uncaught runtime exceptions or `Object.prototype` pollution.
3. **Retry Path**: Non-retryable validation errors (`BadRequestException`) fail fast on attempt 1 without consuming retry budget, while transient downstream faults recover cleanly within bounded retries and never inherit corrupted state from prior rejected inputs.
4. **Authorization Path**: Malformed, oversized, unknown-key, inverted-window, and signature-tampered capability tokens fail closed with machine-readable `CapabilityRejection` codes (`MALFORMED`, `UNKNOWN_KEY`, `BAD_SIGNATURE`).

---

## Edge Cases, Recovery, and Rollback Behavior

- **Prototype Pollution Guard**: Even when JSON-parsed payloads contain own `"__proto__"`, `"constructor"`, or `"prototype"` properties, global `Object.prototype` remains unmodified across sanitization and canonical request hashing.
- **Fail-Fast Boundary Validation**: Oversized headers, cursors, and capability tokens are rejected via O(1) length checks prior to Base64/JSON parsing or cryptographic verification.
- **Stateless Retry Isolation**: Rejected boundary inputs leave zero residual state in validators or pipes; retrying with a valid input immediately succeeds without manual rollback.
- **Contract Preservation**: No HTTP routes, GraphQL schemas, or DTO contracts are modified by this fuzz suite.
