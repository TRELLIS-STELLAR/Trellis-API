import {
  ObservabilityActor,
  ObservabilityAuthorizationError,
  SpanSamplerScrubberService,
  TraceSpanRecord,
  TransientSpanExportError,
} from "./span-sampler-scrubber.service";

const ADMIN_ACTOR: ObservabilityActor = {
  actorId: "obs-admin",
  scopes: ["observability:admin"],
};

const READONLY_ACTOR: ObservabilityActor = {
  actorId: "viewer-1",
  scopes: ["observability:read"],
};

describe("SpanSamplerScrubberService (#517)", () => {
  let service: SpanSamplerScrubberService;

  beforeEach(() => {
    service = new SpanSamplerScrubberService({
      defaultSampleRate: 0.5,
      lowPrioritySampleRate: 0.0,
      slowThresholdMs: 500,
      alwaysSampleErrors: true,
      routeSampleRates: {
        "/health": 0,
        "/payments/settle": 1,
      },
      maxExportRetries: 3,
      exportRetryDelayMs: 0,
      maxDeadLetterSize: 5,
    });
  });

  describe("normal path: deterministic sampling & deep PII scrubbing", () => {
    it("makes deterministic trace-level sampling decisions and honors error, latency, and route overrides", () => {
      const baseSpan: TraceSpanRecord = {
        traceId: "trace-deterministic-1234",
        spanId: "span-1",
        name: "GET /agents",
        route: "/agents",
        status: "OK",
        durationMs: 45,
        attributes: { "http.method": "GET" },
      };

      const first = service.sampleAndScrub(baseSpan);
      const second = service.sampleAndScrub({ ...baseSpan, spanId: "span-2" });
      expect(first.sampled).toBe(second.sampled);

      // Error override always samples even on 0% route
      const errorRes = service.sampleAndScrub({
        ...baseSpan,
        route: "/health",
        status: "ERROR",
      });
      expect(errorRes.sampled).toBe(true);
      expect(errorRes.reason).toBe("error_override");

      // Latency override always samples
      const slowRes = service.sampleAndScrub({
        ...baseSpan,
        route: "/health",
        durationMs: 750,
      });
      expect(slowRes.sampled).toBe(true);
      expect(slowRes.reason).toBe("latency_override");

      // Route 0% drops healthy fast span
      const healthRes = service.sampleAndScrub({
        ...baseSpan,
        route: "/health",
        durationMs: 5,
      });
      expect(healthRes.sampled).toBe(false);
      expect(healthRes.reason).toBe("route_rule");
      expect(healthRes.span).toBeNull();

      // Route 100% keeps span
      const paymentRes = service.sampleAndScrub({
        ...baseSpan,
        route: "/payments/settle",
      });
      expect(paymentRes.sampled).toBe(true);
      expect(paymentRes.reason).toBe("route_rule");
    });

    it("scrubs sensitive keys, nested objects, arrays, and inline PII patterns (email, JWT, Stellar secret, query tokens)", () => {
      const stellarSeed = `S${"A".repeat(55)}`;
      const jwt =
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const span: TraceSpanRecord = {
        traceId: "trace-pii-1",
        spanId: "span-pii-1",
        name: "POST /payments",
        priority: "high",
        attributes: {
          "user.email": "alice@example.com",
          "http.request.header.authorization": `Bearer ${jwt}`,
          "http.url": "https://api.trellis.io/v1/tx?api_key=sk_live_123&page=1",
          notes: `Contact alice@example.com or use seed ${stellarSeed}`,
          nested: {
            password: "super-secret-password",
            safeField: "ok",
            tags: ["public", `token=${jwt}`],
          },
          publicCount: 42,
        },
      };

      const result = service.sampleAndScrub(span);
      expect(result.sampled).toBe(true);
      expect(result.scrubSummary.redactedKeyCount).toBeGreaterThanOrEqual(3);
      expect(result.scrubSummary.redactedPatternCount).toBeGreaterThanOrEqual(
        3,
      );

      const attrs = result.span!.attributes;
      expect(attrs["user.email"]).toBe("[REDACTED]");
      expect(attrs["http.request.header.authorization"]).toBe("[REDACTED]");
      expect(attrs["http.url"]).toBe(
        "https://api.trellis.io/v1/tx?api_key=[REDACTED]&page=1",
      );
      expect(String(attrs["notes"])).not.toContain("alice@example.com");
      expect(String(attrs["notes"])).not.toContain(stellarSeed);
      expect((attrs["nested"] as Record<string, unknown>)["password"]).toBe(
        "[REDACTED]",
      );
      expect((attrs["nested"] as Record<string, unknown>)["safeField"]).toBe(
        "ok",
      );
      expect(attrs["publicCount"]).toBe(42);
    });
  });

  describe("failure & retry paths", () => {
    it("fails closed when a custom scrubber hook throws, never leaking raw PII", () => {
      service.setCustomValueHook(() => {
        throw new Error("Regex engine failure");
      }, ADMIN_ACTOR);

      const res = service.sampleAndScrub({
        traceId: "trace-fail-closed",
        spanId: "span-fc",
        name: "GET /profile",
        priority: "high",
        attributes: {
          bio: "sensitive user bio text",
        },
      });

      expect(res.span?.attributes["bio"]).toBe("[SCRUB_ERROR_REDACTED]");
      expect(res.scrubSummary.failClosedCount).toBe(1);
    });

    it("handles circular references and truncates oversized attribute strings safely", () => {
      const circular: Record<string, unknown> = { ok: "yes" };
      circular.self = circular;

      const res = service.sampleAndScrub({
        traceId: "trace-circ",
        spanId: "span-circ",
        name: "GET /deep",
        priority: "high",
        attributes: {
          loop: circular,
          huge: "x".repeat(1000),
        },
      });

      expect(res.scrubSummary.truncatedCount).toBeGreaterThanOrEqual(2);
      expect(String(res.span?.attributes["huge"])).toContain("[TRUNCATED]");
    });

    it("retries transient exporter errors and dead-letters spans when retries are exhausted", async () => {
      let attempts = 0;
      const span: TraceSpanRecord = {
        traceId: "trace-export-1",
        spanId: "span-export-1",
        name: "POST /submit",
        priority: "high",
        attributes: { ok: true },
      };

      const okRes = await service.exportBatch([span], {
        export: async () => {
          attempts++;
          if (attempts < 3) {
            throw new TransientSpanExportError("Collector 503");
          }
        },
      });
      expect(okRes.exported).toBe(1);
      expect(okRes.attempts).toBe(3);

      // Persistent failure -> dead-letter buffer
      const failRes = await service.exportBatch([span], {
        export: async () => {
          throw new TransientSpanExportError("Collector permanently down");
        },
      });
      expect(failRes.exported).toBe(0);
      expect(failRes.deadLettered).toBe(1);

      const drained = service.drainDeadLetters(ADMIN_ACTOR);
      expect(drained).toHaveLength(1);
      expect(drained[0].spanId).toBe("span-export-1");
    });
  });

  describe("authorization & policy rollback", () => {
    it("enforces observability:admin scope for policy updates, rollbacks, and dead-letter drains", () => {
      expect(() =>
        service.updatePolicy({ defaultSampleRate: 1 }, READONLY_ACTOR),
      ).toThrow(ObservabilityAuthorizationError);

      expect(() => service.rollbackPolicy(READONLY_ACTOR)).toThrow(
        ObservabilityAuthorizationError,
      );

      expect(() => service.drainDeadLetters(READONLY_ACTOR)).toThrow(
        ObservabilityAuthorizationError,
      );
    });

    it("versions policy updates and rolls back cleanly to previous policy", () => {
      const v1 = service.getPolicy();
      expect(v1.version).toBe(1);
      expect(v1.defaultSampleRate).toBe(0.5);

      const v2 = service.updatePolicy(
        {
          defaultSampleRate: 0.9,
          extraRedactedKeys: ["tenant_tax_id"],
        },
        ADMIN_ACTOR,
      );
      expect(v2.version).toBe(2);
      expect(v2.defaultSampleRate).toBe(0.9);

      const scrubCheck = service.sampleAndScrub({
        traceId: "t-extra",
        spanId: "s-extra",
        name: "GET /tax",
        priority: "high",
        attributes: { tenant_tax_id: "TAX-999" },
      });
      expect(scrubCheck.span?.attributes["tenant_tax_id"]).toBe("[REDACTED]");

      const rolledBack = service.rollbackPolicy(ADMIN_ACTOR);
      expect(rolledBack?.version).toBe(1);
      expect(rolledBack?.defaultSampleRate).toBe(0.5);
      expect(service.rollbackPolicy(ADMIN_ACTOR)).toBeNull();
    });
  });
});
