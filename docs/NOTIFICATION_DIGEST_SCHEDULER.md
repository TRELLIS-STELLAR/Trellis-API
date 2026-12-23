# Notification digest batching with quiet hours

`buildDigests` (`src/notifications/digest/digest-scheduler.ts`) batches pending notifications into one digest per user.

- Quiet hours (including overnight windows) suppress the digest; notifications stay pending for the next run.
- Digests are capped (`maxPerDigest`, default 20) and ordered oldest first; the rest remain pending.
- Recovery: the function is pure; callers mark notifications sent only after delivery, so a failed run is simply retried.
