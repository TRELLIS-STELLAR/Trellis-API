# Multi-wallet session binding with hardware signer challenge

`bindWallet` (`src/core/auth/wallet-session-binding.ts`) adds a wallet to a session after a signed challenge.

- The challenge is bound to session, wallet and a random nonce, and expires after 5 minutes.
- Wrong session, expired challenge or bad signature is rejected; binding the same wallet twice is a no-op (retry-safe).
- Rollback: binding returns a new object and never mutates the input; discard it to undo.
