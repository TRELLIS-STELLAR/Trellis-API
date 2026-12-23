import { createHash, randomBytes } from "crypto";

export interface WalletBinding {
  sessionId: string;
  wallets: string[];
}

export interface SignerChallenge {
  sessionId: string;
  wallet: string;
  nonce: string;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export function createSignerChallenge(sessionId: string, wallet: string, now = Date.now()): SignerChallenge {
  return { sessionId, wallet, nonce: randomBytes(16).toString("hex"), expiresAt: now + CHALLENGE_TTL_MS };
}

/** Message the hardware signer must sign; bound to session, wallet and nonce. */
export function challengeMessage(c: SignerChallenge): string {
  return createHash("sha256").update(`${c.sessionId}:${c.wallet}:${c.nonce}`).digest("hex");
}

/**
 * Binds a wallet to a session only when the challenge matches the session and
 * wallet, is unexpired, and the signature verifier accepts it.
 */
export function bindWallet(
  binding: WalletBinding,
  challenge: SignerChallenge,
  signature: string,
  verify: (message: string, wallet: string, signature: string) => boolean,
  now = Date.now(),
): WalletBinding {
  if (challenge.sessionId !== binding.sessionId) throw new Error("challenge belongs to another session");
  if (now > challenge.expiresAt) throw new Error("challenge expired");
  if (!verify(challengeMessage(challenge), challenge.wallet, signature)) throw new Error("invalid signature");
  if (binding.wallets.includes(challenge.wallet)) return binding;
  return { ...binding, wallets: [...binding.wallets, challenge.wallet] };
}
