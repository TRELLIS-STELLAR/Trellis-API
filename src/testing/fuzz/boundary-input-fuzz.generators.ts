import { mulberry32, PRNG } from "src/testing/property-test-harness";

/**
 * Deterministic fuzz input generators for malformed boundary testing (#620).
 *
 * Uses Mulberry32 so every failure can be reproduced locally or in CI by
 * setting `FUZZ_SEED=<seed>`.
 */
const ALPHANUMERIC =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export const DEFAULT_FUZZ_SEED = 0x620f0221;

export const MAX_STROOPS_INT64 = 9_223_372_036_854_775_807n;

export const CONTROL_AND_UNICODE_SAMPLES: readonly string[] = [
  "\u0000",
  "\r\nX-Injected: true",
  "\ud800",
  "\udfff",
  "\u202e",
  "\u200b",
  "\ufeff",
  "\u001b[31m",
  "\t\n\v\f",
];

export const PATHOLOGICAL_NUMBERS: readonly number[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  -1,
  -0.0000001,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
];

export const PROTO_POLLUTION_KEYS: readonly string[] = [
  "__proto__",
  "constructor",
  "prototype",
];

export interface FuzzRng {
  readonly seed: number;
  readonly next: PRNG;
  nextInt(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  nextString(length: number, alphabet?: string): string;
}

export function resolveFuzzSeed(fallback = DEFAULT_FUZZ_SEED): number {
  const raw = process.env.FUZZ_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      return parsed >>> 0;
    }
  }
  return fallback >>> 0;
}

export function createFuzzRng(seed = resolveFuzzSeed()): FuzzRng {
  const normalizedSeed = seed >>> 0;
  const next = mulberry32(normalizedSeed);

  const nextInt = (min: number, max: number): number => {
    return Math.floor(next() * (max - min + 1)) + min;
  };

  const pick = <T>(items: readonly T[]): T => {
    return items[nextInt(0, items.length - 1)];
  };

  const nextString = (length: number, alphabet = ALPHANUMERIC): string => {
    let out = "";
    for (let i = 0; i < length; i += 1) {
      out += alphabet[nextInt(0, alphabet.length - 1)];
    }
    return out;
  };

  return { seed: normalizedSeed, next, nextInt, pick, nextString };
}

export function generateExtremeBoundaryString(
  rng: FuzzRng,
  boundaryLength = 128,
): string {
  const kind = rng.nextInt(0, 7);
  switch (kind) {
    case 0:
      return "";
    case 1:
      return " ".repeat(rng.nextInt(1, 16));
    case 2:
      return `${rng.nextString(4)}\u0000${rng.nextString(4)}`;
    case 3:
      return `${rng.nextString(3)}${rng.pick(CONTROL_AND_UNICODE_SAMPLES)}tail`;
    case 4:
      return "x".repeat(boundaryLength + 1);
    case 5:
      return "a".repeat(boundaryLength * 16);
    case 6:
      return `<script>alert("${rng.nextString(6)}")</script>`;
    default:
      return `${rng.nextString(4)}\ud800${rng.nextString(4)}\udfff`;
  }
}

export function generateMalformedCursor(rng: FuzzRng): string {
  const kind = rng.nextInt(0, 10);
  const sampleId = "550e8400-e29b-41d4-a716-446655440000";
  const encodeUrl = (payload: unknown): string => {
    return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  };

  switch (kind) {
    case 0:
      return "";
    case 1:
      return "A".repeat(513 + rng.nextInt(0, 128));
    case 2:
      return `${rng.nextString(12)}!@#$%`;
    case 3:
      return Buffer.from("{broken-json", "utf8").toString("base64url");
    case 4:
      return encodeUrl({
        v: 2 + rng.nextInt(0, 5),
        createdAt: "2026-01-01T00:00:00.000Z",
        id: sampleId,
      });
    case 5:
      return encodeUrl({
        v: 1,
        createdAt: "not-a-timestamp",
        id: sampleId,
      });
    case 6:
      return encodeUrl({
        v: 1,
        createdAt: "2026-01-01T00:00:00Z",
        id: sampleId,
      });
    case 7:
      return encodeUrl({
        v: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        id: `invalid-uuid-${rng.nextString(6)}`,
      });
    case 8:
      return Buffer.from("[]", "utf8").toString("base64url");
    case 9:
      return Buffer.from(
        '{"__proto__":{"polluted":true},"v":1}',
        "utf8",
      ).toString("base64url");
    default:
      return `${rng.nextString(10)}\u0000${rng.nextString(10)}`;
  }
}

export function generateMalformedStellarAddress(
  rng: FuzzRng,
  validPublicKey?: string,
): string {
  const kind = rng.nextInt(0, 7);
  const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  switch (kind) {
    case 0:
      return "";
    case 1:
      return `X${rng.nextString(55, base32)}`;
    case 2:
      return `G${rng.nextString(rng.nextInt(1, 54), base32)}`;
    case 3:
      return `G${rng.nextString(56 + rng.nextInt(1, 20), base32)}`;
    case 4:
      return `C${rng.nextString(55, base32)}`.toLowerCase();
    case 5: {
      if (validPublicKey && validPublicKey.length === 56) {
        const last = validPublicKey[55] === "A" ? "B" : "A";
        return `${validPublicKey.slice(0, 55)}${last}`;
      }
      return `G${"A".repeat(55)}`;
    }
    case 6: {
      const left = rng.nextString(20, base32);
      const right = rng.nextString(34, base32);
      return `G${left}\u0000${right}`;
    }
    default:
      return ` ${validPublicKey ?? `G${"B".repeat(55)}`} `;
  }
}

export function generateMalformedAmount(rng: FuzzRng): unknown {
  const kind = rng.nextInt(0, 9);
  switch (kind) {
    case 0:
      return "";
    case 1:
      return "-10.0000000";
    case 2:
      return "0";
    case 3:
      return "1.12345678";
    case 4:
      return "999999999999999999999999.0000000";
    case 5:
      return "1e5";
    case 6:
      return rng.pick(PATHOLOGICAL_NUMBERS);
    case 7:
      return "12.34\u00005";
    case 8:
      return "12.34.56";
    default:
      return null;
  }
}

export function generatePrototypePollutionPayload(
  rng: FuzzRng,
): Record<string, unknown> {
  const key = rng.pick(PROTO_POLLUTION_KEYS);
  const tag = rng.nextString(8);
  const rawJson = [
    `{"${key}":{"polluted_${tag}":true},`,
    `"nested":{"constructor":{"prototype":{"injected":"${tag}"}}},`,
    `"label":"safe-${tag}"}`,
  ].join("");
  return JSON.parse(rawJson) as Record<string, unknown>;
}

export function generateMalformedCapabilityToken(
  rng: FuzzRng,
  validToken?: string,
): unknown {
  const kind = rng.nextInt(0, 10);
  switch (kind) {
    case 0:
      return "";
    case 1:
      return null;
    case 2:
      return 12345;
    case 3:
      return `cap1.${"a".repeat(1100)}.sig`;
    case 4:
      return `cap2.${rng.nextString(32)}.${rng.nextString(43)}`;
    case 5:
      return `cap1.${rng.nextString(32)}`;
    case 6:
      return `cap1.${rng.nextString(16)}!$.${rng.nextString(43)}`;
    case 7:
      return `cap1.${Buffer.from("not-json").toString("base64url")}.abc`;
    case 8: {
      const badClaims = Buffer.from(
        JSON.stringify({ v: 1, kid: "missing", sub: "", act: "bad" }),
        "utf8",
      ).toString("base64url");
      return `cap1.${badClaims}.${rng.nextString(43)}`;
    }
    case 9: {
      if (validToken) {
        const parts = validToken.split(".");
        if (parts.length === 3) {
          const flipped = parts[2][0] === "A" ? "B" : "A";
          return `${parts[0]}.${parts[1]}.${flipped}${parts[2].slice(1)}`;
        }
      }
      return `cap1.${rng.nextString(40)}.${rng.nextString(43)}`;
    }
    default:
      return `cap1.${rng.nextString(10)}\u0000.${rng.nextString(43)}`;
  }
}

export interface AmountValidationResult {
  valid: boolean;
  stroops?: bigint;
  reason?: string;
}

export function validateDecimalStroopAmount(
  raw: unknown,
): AmountValidationResult {
  if (typeof raw !== "string") {
    return { valid: false, reason: "amount must be a decimal string" };
  }
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(raw)) {
    return { valid: false, reason: "malformed decimal amount format" };
  }
  const [wholePart, fracPart = ""] = raw.split(".");
  const paddedFrac = fracPart.padEnd(7, "0");
  const stroops = BigInt(wholePart) * 10_000_000n + BigInt(paddedFrac);
  if (stroops <= 0n) {
    return { valid: false, reason: "amount must be strictly positive" };
  }
  if (stroops > MAX_STROOPS_INT64) {
    return { valid: false, reason: "amount exceeds int64 stroop bound" };
  }
  return { valid: true, stroops };
}

export interface BoundaryRetryOptions {
  maxRetries: number;
  isRetryable: (error: unknown) => boolean;
  onAttemptFailed?: (attempt: number, error: unknown) => void;
}

export async function executeBoundaryWithRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: BoundaryRetryOptions,
): Promise<{ value: T; attempts: number }> {
  const maxRetries = Math.max(0, options.maxRetries);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const value = await operation(attempt);
      return { value, attempts: attempt };
    } catch (error) {
      lastError = error;
      options.onAttemptFailed?.(attempt, error);
      if (!options.isRetryable(error) || attempt > maxRetries) {
        throw error;
      }
    }
  }

  throw lastError;
}
