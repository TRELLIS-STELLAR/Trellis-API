# Privacy redaction tests

`src/common/redaction.privacy.spec.ts` covers `redactSensitive` for logs and exports.

- Covered: key-based redaction, arrays (exports), repeat calls on the same input, depth cap.
- Edge cases: cycles become `[Circular]`; depth past `MAX_REDACTION_DEPTH` becomes `[MAX_DEPTH]`.
- Recovery: redaction is pure; no state to roll back. Existing contracts are unchanged.
