// SPDX-License-Identifier: MIT
import { createHmac, timingSafeEqual } from 'node:crypto';

export type SensitiveAction =
  | 'payout:execute'
  | 'records:export_hidden'
  | 'keys:rotate';

export interface CapabilityGrantClaims {
  grantId: string;
  subjectId: string;
  action: SensitiveAction;
  resourceId: string;
  issuedAtMs: number;
  expiresAtMs: number;
  singleUse: boolean;
}

export interface SignedCapabilityGrant {
  claims: CapabilityGrantClaims;
  signature: string;
}

export interface GrantNonceStore {
  consumeOnce(grantId: string, expiresAtMs: number): Promise<'claimed' | 'replayed'>;
  isRevoked(grantId: string): Promise<boolean>;
}

export interface CapabilityGateResult<T> {
  status: number;
  attempts: number;
  body:
    | { ok: true; data: T }
    | { error: string; reason?: string };
}

export interface CapabilityGateOptions {
  signingSecret: string;
  maxTtlMs?: number;
  clockSkewMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  nowMs?: () => number;
}

function canonicalizeClaims(claims: CapabilityGrantClaims): string {
  return JSON.stringify({
    grantId: claims.grantId,
    subjectId: claims.subjectId,
    action: claims.action,
    resourceId: claims.resourceId,
    issuedAtMs: claims.issuedAtMs,
    expiresAtMs: claims.expiresAtMs,
    singleUse: claims.singleUse,
  });
}

export function signCapabilityGrant(
  claims: CapabilityGrantClaims,
  secret: string,
): SignedCapabilityGrant {
  const sig = createHmac('sha256', secret)
    .update(canonicalizeClaims(claims))
    .digest('hex');
  return { claims, signature: sig };
}

function verifySignature(
  grant: SignedCapabilityGrant,
  secret: string,
): boolean {
  const expectedHex = createHmac('sha256', secret)
    .update(canonicalizeClaims(grant.claims))
    .digest('hex');
  const a = Buffer.from(grant.signature, 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function createCapabilityGate(
  nonceStore: GrantNonceStore,
  options: CapabilityGateOptions,
) {
  const maxTtlMs = options.maxTtlMs ?? 15 * 60 * 1000;
  const clockSkewMs = options.clockSkewMs ?? 5_000;
  const maxRetries = options.maxRetries ?? 2;
  const baseBackoffMs = options.baseBackoffMs ?? 5;
  const nowMs = options.nowMs ?? (() => Date.now());

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function executeWithGrant<T>(params: {
    grant: SignedCapabilityGrant | null | undefined;
    callerSubjectId?: string;
    expectedAction: SensitiveAction;
    expectedResourceId: string;
    run: () => Promise<T>;
  }): Promise<CapabilityGateResult<T>> {
    const { grant, callerSubjectId, expectedAction, expectedResourceId, run } = params;

    if (!callerSubjectId) {
      return { status: 401, attempts: 0, body: { error: 'UNAUTHORIZED' } };
    }

    if (!grant?.claims || !grant.signature) {
      return { status: 403, attempts: 0, body: { error: 'MISSING_CAPABILITY_GRANT' } };
    }

    if (!verifySignature(grant, options.signingSecret)) {
      return { status: 403, attempts: 0, body: { error: 'INVALID_GRANT_SIGNATURE' } };
    }

    const { claims } = grant;
    const now = nowMs();

    if (claims.subjectId !== callerSubjectId) {
      return { status: 403, attempts: 0, body: { error: 'GRANT_SUBJECT_MISMATCH' } };
    }
    if (claims.action !== expectedAction || claims.resourceId !== expectedResourceId) {
      return { status: 403, attempts: 0, body: { error: 'GRANT_SCOPE_MISMATCH' } };
    }
    if (claims.expiresAtMs <= claims.issuedAtMs || claims.expiresAtMs - claims.issuedAtMs > maxTtlMs) {
      return { status: 403, attempts: 0, body: { error: 'INVALID_GRANT_TTL' } };
    }
    if (now > claims.expiresAtMs + clockSkewMs) {
      return { status: 403, attempts: 0, body: { error: 'CAPABILITY_GRANT_EXPIRED' } };
    }

    let attempt = 0;

    while (true) {
      attempt += 1;
      try {
        if (await nonceStore.isRevoked(claims.grantId)) {
          return { status: 403, attempts: attempt, body: { error: 'CAPABILITY_GRANT_REVOKED' } };
        }

        if (claims.singleUse) {
          const outcome = await nonceStore.consumeOnce(claims.grantId, claims.expiresAtMs);
          if (outcome === 'replayed') {
            return { status: 409, attempts: attempt, body: { error: 'CAPABILITY_GRANT_REPLAYED' } };
          }
        }

        const data = await run();
        return { status: 200, attempts: attempt, body: { ok: true, data } };
      } catch (err) {
        const transient =
          err instanceof Error &&
          (err.message.includes('TRANSIENT') || err.message.includes('TIMEOUT'));
        if (!transient || attempt > maxRetries) {
          return {
            status: 503,
            attempts: attempt,
            body: { error: 'GRANT_STORE_UNAVAILABLE' },
          };
        }
        await sleep(baseBackoffMs * 2 ** (attempt - 1));
      }
    }
  }

  return { executeWithGrant };
}