import { BadRequestException } from "@nestjs/common";
import { StrKey } from "@stellar/stellar-sdk";
import {
  MAX_CORRELATION_ID_LENGTH,
  normalizeCorrelationId,
  resolveInboundCorrelationId,
} from "src/common/correlation/correlation-context";
import { IdempotencyService } from "src/common/idempotency/idempotency.service";
import { CursorPaginationService } from "src/common/pagination/cursor-pagination.service";
import { InputLimitsPipe } from "src/common/pipes/input-limits.pipe";
import {
  sanitizeValueDeep,
  sanitizeXssString,
} from "src/common/sanitizers/html-sanitizer";
import {
  validatePayloadLimits,
  validateQueryParamsCardinality,
} from "src/common/validation/input-limits.validator";
import {
  buildKeyRing,
  decodeCapabilityToken,
  encodeCapabilityToken,
} from "src/core/auth/capability/capability-token.codec";
import {
  CapabilityAction,
  CapabilityClaims,
  CapabilityRejection,
  MAX_CAPABILITY_TOKEN_LENGTH,
} from "src/core/auth/capability/capability-token.types";
import {
  createFuzzRng,
  executeBoundaryWithRetry,
  FuzzRng,
  generateExtremeBoundaryString,
  generateMalformedAmount,
  generateMalformedCapabilityToken,
  generateMalformedCursor,
  generateMalformedStellarAddress,
  generatePrototypePollutionPayload,
  PATHOLOGICAL_NUMBERS,
  resolveFuzzSeed,
  validateDecimalStroopAmount,
} from "./boundary-input-fuzz.generators";

function makeDeterministicUuid(rng: FuzzRng): string {
  const hex = "0123456789abcdef";
  const part1 = rng.nextString(8, hex);
  const part2 = rng.nextString(4, hex);
  const part3 = `4${rng.nextString(3, hex)}`;
  const part4 = `a${rng.nextString(3, hex)}`;
  const part5 = rng.nextString(12, hex);
  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}

function makeNestedObject(depth: number): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current = root;
  for (let i = 0; i < depth; i += 1) {
    const next: Record<string, unknown> = {};
    current.child = next;
    current = next;
  }
  current.leaf = "ok";
  return root;
}

describe("Malformed boundary inputs fuzz suite (#620)", () => {
  const seed = resolveFuzzSeed();
  const pagination = new CursorPaginationService();
  const idempotency = new IdempotencyService({} as never);
  const limitsPipe = new InputLimitsPipe({
    maxDepth: 6,
    maxObjectKeys: 20,
    maxTotalKeys: 60,
    maxArrayLength: 50,
    maxStringLength: 256,
  });

  describe("normal path: valid boundary inputs round-trip cleanly", () => {
    it("round-trips valid cursors, correlation IDs, amounts, and keys", () => {
      const rng = createFuzzRng(seed);
      for (let i = 0; i < 60; i += 1) {
        const ts = 1_700_000_000_000 + rng.nextInt(0, 999_999);
        const createdAt = new Date(ts);
        const id = makeDeterministicUuid(rng);
        const encoded = pagination.encode({ createdAt, id });
        const decoded = pagination.decode(encoded);
        expect(decoded.id).toBe(id);
        expect(decoded.createdAt.toISOString()).toBe(createdAt.toISOString());

        const corrId = `req_${rng.nextString(rng.nextInt(8, 32))}`;
        expect(normalizeCorrelationId(corrId)).toBe(corrId);

        const whole = rng.nextInt(1, 50_000);
        const frac = String(rng.nextInt(0, 9_999_999)).padStart(7, "0");
        const amountCheck = validateDecimalStroopAmount(`${whole}.${frac}`);
        expect(amountCheck.valid).toBe(true);
        expect(amountCheck.stroops).toBeGreaterThan(0n);

        const rawKey = `key_${rng.nextString(rng.nextInt(8, 64))}`;
        expect(idempotency.assertValidKey(rawKey)).toBe(rawKey);
      }
    });

    it("accepts bounded payloads and valid Stellar public keys", () => {
      const rng = createFuzzRng(seed + 1);
      for (let i = 0; i < 25; i += 1) {
        const bytes = Buffer.alloc(32, (i % 250) + 1);
        const pubKey = StrKey.encodeEd25519PublicKey(bytes);
        expect(StrKey.isValidEd25519PublicKey(pubKey)).toBe(true);

        const payload = {
          account: pubKey,
          memo: rng.nextString(24),
          tags: [rng.nextString(8), rng.nextString(8)],
        };
        const out = limitsPipe.transform(payload, { type: "body" });
        expect(out).toEqual(payload);
      }
    });
  });

  describe("failure path: malformed boundary inputs fail closed", () => {
    it("rejects 150 fuzzed malformed pagination cursors with 400", () => {
      const rng = createFuzzRng(seed + 10);
      for (let i = 0; i < 150; i += 1) {
        const badCursor = generateMalformedCursor(rng);
        expect(() => pagination.decode(badCursor)).toThrow(BadRequestException);
      }
    });

    it("rejects oversized, deeply nested, and wide payloads via pipe", () => {
      const rng = createFuzzRng(seed + 20);
      for (let i = 0; i < 30; i += 1) {
        const deep = makeNestedObject(7 + rng.nextInt(0, 8));
        const runDeep = () => limitsPipe.transform(deep, { type: "body" });
        expect(runDeep).toThrow(BadRequestException);

        const wide: Record<string, string> = {};
        for (let k = 0; k < 25; k += 1) {
          wide[`k_${k}`] = "v";
        }
        const runWide = () => limitsPipe.transform(wide, { type: "body" });
        expect(runWide).toThrow(BadRequestException);

        const oversized = { text: "z".repeat(257 + rng.nextInt(0, 512)) };
        const result = validatePayloadLimits(oversized, {
          maxStringLength: 256,
        });
        expect(result.valid).toBe(false);
        expect(result.violations[0].code).toBe("INPUT_SIZE_EXCEEDED");
      }

      const hugeQuery: Record<string, string> = {};
      for (let q = 0; q < 60; q += 1) {
        hugeQuery[`p${q}`] = "1";
      }
      const queryViolation = validateQueryParamsCardinality(hugeQuery, 50);
      expect(queryViolation?.code).toBe("QUERY_CARDINALITY_EXCEEDED");
    });

    it("neutralizes null bytes, surrogates, XSS, and proto pollution", () => {
      const rng = createFuzzRng(seed + 30);
      const baselineProtoKeys = Object.keys(Object.prototype);

      for (let i = 0; i < 100; i += 1) {
        const hostile = generateExtremeBoundaryString(rng, 128);
        const sanitized = sanitizeXssString(hostile);
        expect(typeof sanitized).toBe("string");
        expect(sanitized.toLowerCase()).not.toContain("<script");

        const pollutedPayload = generatePrototypePollutionPayload(rng);
        const cleaned = sanitizeValueDeep(pollutedPayload);
        expect(cleaned).toBeDefined();

        const hash = idempotency.hashRequest(pollutedPayload);
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
      }

      expect(Object.keys(Object.prototype)).toEqual(baselineProtoKeys);
      expect(({} as Record<string, unknown>).injected).toBeUndefined();
    });

    it("rejects malformed Stellar addresses, amounts, and headers", () => {
      const rng = createFuzzRng(seed + 40);
      const validKey = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));

      for (let i = 0; i < 120; i += 1) {
        const badAddress = generateMalformedStellarAddress(rng, validKey);
        expect(StrKey.isValidEd25519PublicKey(badAddress)).toBe(false);
        expect(StrKey.isValidContract(badAddress)).toBe(false);

        const badAmount = generateMalformedAmount(rng);
        const check = validateDecimalStroopAmount(badAmount);
        expect(check.valid).toBe(false);

        const badHeader = generateExtremeBoundaryString(rng, 64);
        const resolved = resolveInboundCorrelationId({
          "x-correlation-id": badHeader,
        });
        const idLength = resolved.correlationId.length;
        expect(idLength).toBeLessThanOrEqual(MAX_CORRELATION_ID_LENGTH);
        expect(resolved.source).toBe("generated");
        expect(resolved.rejected).toBe(true);
      }

      for (const num of PATHOLOGICAL_NUMBERS) {
        expect(validateDecimalStroopAmount(num).valid).toBe(false);
      }
    });
  });

  describe("retry path: rejected inputs never poison valid retries", () => {
    it("fails fast on bad inputs and recovers transient faults", async () => {
      const rng = createFuzzRng(seed + 50);
      const isTransient = (err: unknown): boolean =>
        err instanceof Error && err.message === "TRANSIENT_TIMEOUT";

      for (let i = 0; i < 20; i += 1) {
        const badCursor = generateMalformedCursor(rng);
        let nonRetryableAttempts = 0;

        const badRun = executeBoundaryWithRetry(
          async () => {
            nonRetryableAttempts += 1;
            return pagination.decode(badCursor);
          },
          {
            maxRetries: 3,
            isRetryable: (err) => !(err instanceof BadRequestException),
          },
        );
        await expect(badRun).rejects.toThrow(BadRequestException);
        expect(nonRetryableAttempts).toBe(1);

        const validPos = {
          createdAt: new Date(1_710_000_000_000 + i * 1000),
          id: makeDeterministicUuid(rng),
        };
        const validCursor = pagination.encode(validPos);
        const failCount = rng.nextInt(1, 2);

        const recovered = await executeBoundaryWithRetry(
          async (attempt) => {
            if (attempt <= failCount) {
              throw new Error("TRANSIENT_TIMEOUT");
            }
            return pagination.decode(validCursor);
          },
          { maxRetries: 3, isRetryable: isTransient },
        );

        expect(recovered.attempts).toBe(failCount + 1);
        expect(recovered.value.id).toBe(validPos.id);
      }
    });
  });

  describe("authorization path: malformed tokens fail closed", () => {
    it("rejects 200 fuzzed capability tokens deterministically", () => {
      const rng = createFuzzRng(seed + 60);
      const ring = buildKeyRing(["primary-signing-secret-v1"]);
      const otherRing = buildKeyRing(["untrusted-foreign-secret-v2"]);
      const activeKey = ring.active;
      const otherKey = otherRing.active;
      expect(activeKey).not.toBeNull();
      expect(otherKey).not.toBeNull();
      if (!activeKey || !otherKey) {
        return;
      }

      const validClaims: CapabilityClaims = {
        v: 1,
        kid: activeKey.kid,
        jti: makeDeterministicUuid(rng),
        sub: "user-auth-1",
        act: CapabilityAction.API_KEY_CREATE,
        res: null,
        iat: 1_700_000_000,
        exp: 1_700_000_300,
      };
      const validToken = encodeCapabilityToken(validClaims, activeKey);
      const okDecoded = decodeCapabilityToken(validToken, ring);
      expect(okDecoded.ok).toBe(true);

      const foreignToken = encodeCapabilityToken(validClaims, otherKey);
      const foreignResult = decodeCapabilityToken(foreignToken, ring);
      expect(foreignResult).toEqual({
        ok: false,
        reason: CapabilityRejection.UNKNOWN_KEY,
      });

      const oversized = `cap1.${"a".repeat(MAX_CAPABILITY_TOKEN_LENGTH)}.sig`;
      expect(decodeCapabilityToken(oversized, ring)).toEqual({
        ok: false,
        reason: CapabilityRejection.MALFORMED,
      });

      const invertedClaims = {
        ...validClaims,
        iat: 1_700_000_500,
        exp: 1_700_000_400,
      };
      const invertedToken = encodeCapabilityToken(invertedClaims, activeKey);
      expect(decodeCapabilityToken(invertedToken, ring)).toEqual({
        ok: false,
        reason: CapabilityRejection.MALFORMED,
      });

      for (let i = 0; i < 200; i += 1) {
        const hostileToken = generateMalformedCapabilityToken(rng, validToken);
        const decoded = decodeCapabilityToken(hostileToken, ring);
        expect(decoded.ok).toBe(false);
        if (decoded.ok === false) {
          expect([
            CapabilityRejection.MALFORMED,
            CapabilityRejection.BAD_SIGNATURE,
            CapabilityRejection.UNKNOWN_KEY,
          ]).toContain(decoded.reason);
        }
      }
    });
  });
});
