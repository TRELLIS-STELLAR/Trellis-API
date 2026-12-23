import { Injectable, Logger, Optional } from "@nestjs/common";
import { createHash } from "crypto";

export interface TraceSpanRecord {
  traceId: string;
  spanId: string;
  name: string;
  service?: string;
  route?: string;
  status?: "OK" | "ERROR" | "UNSET";
  durationMs?: number;
  priority?: "low" | "normal" | "high";
  attributes: Record<string, unknown>;
}

export interface ObservabilityActor {
  actorId: string;
  scopes: string[];
}

export interface SpanSamplerPolicy {
  version: number;
  defaultSampleRate: number;
  lowPrioritySampleRate: number;
  slowThresholdMs: number;
  alwaysSampleErrors: boolean;
  routeSampleRates: Record<string, number>;
  serviceSampleRates: Record<string, number>;
  extraRedactedKeys: string[];
  maxAttributeDepth: number;
  maxAttributeStringLength: number;
  maxExportRetries: number;
  exportRetryDelayMs: number;
  maxDeadLetterSize: number;
}

export type SamplingDecisionReason =
  | "error_override"
  | "latency_override"
  | "high_priority"
  | "route_rule"
  | "service_rule"
  | "low_priority_rule"
  | "default_rate";

export interface ScrubAuditSummary {
  redactedKeyCount: number;
  redactedPatternCount: number;
  truncatedCount: number;
  failClosedCount: number;
}

export interface SampledSpanResult {
  sampled: boolean;
  reason: SamplingDecisionReason;
  effectiveRate: number;
  span: TraceSpanRecord | null;
  scrubSummary: ScrubAuditSummary;
}

export interface SpanBatchExporter {
  export(spans: TraceSpanRecord[]): Promise<void>;
}

export interface BatchExportResult {
  submitted: number;
  sampled: number;
  exported: number;
  deadLettered: number;
  attempts: number;
  error?: string;
}

export class ObservabilityAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ObservabilityAuthorizationError";
  }
}

export class TransientSpanExportError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "TransientSpanExportError";
  }
}

/**
 * Mandatory hard-PII keys that are ALWAYS redacted regardless of policy updates.
 */
const MANDATORY_HARD_PII_KEYS = new Set([
  "password",
  "passwd",
  "secret",
  "private_key",
  "privatekey",
  "stellar_secret",
  "seed",
  "mnemonic",
  "authorization",
  "cookie",
  "set_cookie",
  "x_api_key",
  "api_key",
  "apikey",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "token",
  "ssn",
  "credit_card",
  "creditcard",
  "card_number",
  "cvv",
  "email",
  "phone",
  "phone_number",
  "phonenumber",
]);

const REDACTED_VALUE = "[REDACTED]";
const SCRUB_ERROR_VALUE = "[SCRUB_ERROR_REDACTED]";

const PII_VALUE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  // Email addresses
  {
    name: "email",
    regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  },
  // Bearer / JWT tokens
  {
    name: "jwt_or_bearer",
    regex:
      /\bBearer\s+[A-Za-z0-9\-._~+/]+=*|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  // Stellar secret seed keys (S followed by 55 base32 chars)
  {
    name: "stellar_secret",
    regex: /\bS[A-Z2-7]{55}\b/g,
  },
  // EVM 64-hex private keys (0x + 64 hex)
  {
    name: "evm_private_key",
    regex: /\b0x[a-fA-F0-9]{64}\b/g,
  },
  // US SSN pattern
  {
    name: "ssn",
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  // Credit card-like 13-19 digit sequences (with optional dashes/spaces)
  {
    name: "credit_card",
    regex: /\b(?:\d[ -]*?){13,19}\b/g,
  },
  // Sensitive URL query parameters
  {
    name: "sensitive_query_param",
    regex:
      /([?&](?:api_?key|token|access_token|secret|password|auth)=)[^&#\s]+/gi,
  },
];

function normalizeKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
}

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 0;
  return Math.min(1, Math.max(0, rate));
}

function deterministicTraceBucket(traceId: string): number {
  const hash = createHash("sha256").update(traceId).digest();
  // Read unsigned 32-bit int and map to [0, 1)
  const uint32 = hash.readUInt32BE(0);
  return uint32 / 0x1_0000_0000;
}

/**
 * Deterministic trace span sampler with deep PII attribute scrubbing,
 * policy versioning & rollback, fail-closed scrubbing, and bounded retry export.
 */
@Injectable()
export class SpanSamplerScrubberService {
  private readonly logger = new Logger(SpanSamplerScrubberService.name);
  private policy: SpanSamplerPolicy;
  private readonly policyHistory: SpanSamplerPolicy[] = [];
  private readonly deadLetterBuffer: TraceSpanRecord[] = [];
  private customValueHook?: (key: string, value: string) => string;

  constructor(@Optional() initialPolicy: Partial<SpanSamplerPolicy> = {}) {
    this.policy = {
      version: 1,
      defaultSampleRate: clampRate(initialPolicy.defaultSampleRate ?? 0.25),
      lowPrioritySampleRate: clampRate(
        initialPolicy.lowPrioritySampleRate ?? 0.05,
      ),
      slowThresholdMs: initialPolicy.slowThresholdMs ?? 1000,
      alwaysSampleErrors: initialPolicy.alwaysSampleErrors ?? true,
      routeSampleRates: { ...(initialPolicy.routeSampleRates ?? {}) },
      serviceSampleRates: { ...(initialPolicy.serviceSampleRates ?? {}) },
      extraRedactedKeys: [...(initialPolicy.extraRedactedKeys ?? [])],
      maxAttributeDepth: initialPolicy.maxAttributeDepth ?? 6,
      maxAttributeStringLength: initialPolicy.maxAttributeStringLength ?? 512,
      maxExportRetries: initialPolicy.maxExportRetries ?? 3,
      exportRetryDelayMs: initialPolicy.exportRetryDelayMs ?? 10,
      maxDeadLetterSize: initialPolicy.maxDeadLetterSize ?? 200,
    };
  }

  getPolicy(): SpanSamplerPolicy {
    return {
      ...this.policy,
      routeSampleRates: { ...this.policy.routeSampleRates },
      serviceSampleRates: { ...this.policy.serviceSampleRates },
      extraRedactedKeys: [...this.policy.extraRedactedKeys],
    };
  }

  /**
   * Registers an optional custom string scrubber hook (for tenant-specific patterns).
   * If this hook throws, scrubbing fails closed and replaces the attribute value.
   */
  setCustomValueHook(
    hook: ((key: string, value: string) => string) | undefined,
    actor: ObservabilityActor,
  ): void {
    this.assertAdmin(actor);
    this.customValueHook = hook;
  }

  /**
   * Updates sampling and scrubbing policy with versioned snapshot for rollback.
   */
  updatePolicy(
    patch: Partial<Omit<SpanSamplerPolicy, "version">>,
    actor: ObservabilityActor,
  ): SpanSamplerPolicy {
    this.assertAdmin(actor);

    this.policyHistory.push(this.getPolicy());
    this.policy = {
      ...this.policy,
      ...patch,
      version: this.policy.version + 1,
      defaultSampleRate: clampRate(
        patch.defaultSampleRate ?? this.policy.defaultSampleRate,
      ),
      lowPrioritySampleRate: clampRate(
        patch.lowPrioritySampleRate ?? this.policy.lowPrioritySampleRate,
      ),
      routeSampleRates: patch.routeSampleRates
        ? Object.fromEntries(
            Object.entries(patch.routeSampleRates).map(([k, v]) => [
              k,
              clampRate(v),
            ]),
          )
        : { ...this.policy.routeSampleRates },
      serviceSampleRates: patch.serviceSampleRates
        ? Object.fromEntries(
            Object.entries(patch.serviceSampleRates).map(([k, v]) => [
              k,
              clampRate(v),
            ]),
          )
        : { ...this.policy.serviceSampleRates },
      extraRedactedKeys: patch.extraRedactedKeys
        ? [...patch.extraRedactedKeys]
        : [...this.policy.extraRedactedKeys],
    };

    return this.getPolicy();
  }

  /**
   * Atomically restores the previous known-good policy snapshot.
   */
  rollbackPolicy(actor: ObservabilityActor): SpanSamplerPolicy | null {
    this.assertAdmin(actor);
    const previous = this.policyHistory.pop();
    if (!previous) return null;
    this.policy = previous;
    return this.getPolicy();
  }

  /**
   * Evaluates deterministic trace sampling and scrubs PII attributes on kept spans.
   */
  sampleAndScrub(span: TraceSpanRecord): SampledSpanResult {
    const decision = this.evaluateSampling(span);
    const emptyAudit: ScrubAuditSummary = {
      redactedKeyCount: 0,
      redactedPatternCount: 0,
      truncatedCount: 0,
      failClosedCount: 0,
    };

    if (!decision.sampled) {
      return {
        sampled: false,
        reason: decision.reason,
        effectiveRate: decision.rate,
        span: null,
        scrubSummary: emptyAudit,
      };
    }

    const { attributes, summary } = this.scrubAttributes(span.attributes ?? {});
    return {
      sampled: true,
      reason: decision.reason,
      effectiveRate: decision.rate,
      span: {
        ...span,
        attributes,
      },
      scrubSummary: summary,
    };
  }

  /**
   * Recursively scrubs PII keys and inline PII value patterns from span attributes.
   * Fails closed on any unexpected scrubber error.
   */
  scrubAttributes(attributes: Record<string, unknown>): {
    attributes: Record<string, unknown>;
    summary: ScrubAuditSummary;
  } {
    const summary: ScrubAuditSummary = {
      redactedKeyCount: 0,
      redactedPatternCount: 0,
      truncatedCount: 0,
      failClosedCount: 0,
    };
    const seen = new WeakSet<object>();
    const scrubbed = this.scrubObject(attributes, 0, seen, summary);
    return { attributes: scrubbed, summary };
  }

  /**
   * Samples, scrubs, and exports a batch of spans with bounded retries and
   * dead-letter buffering on persistent exporter failures.
   */
  async exportBatch(
    spans: TraceSpanRecord[],
    exporter: SpanBatchExporter,
  ): Promise<BatchExportResult> {
    const kept: TraceSpanRecord[] = [];
    for (const span of spans) {
      const res = this.sampleAndScrub(span);
      if (res.sampled && res.span) {
        kept.push(res.span);
      }
    }

    if (kept.length === 0) {
      return {
        submitted: spans.length,
        sampled: 0,
        exported: 0,
        deadLettered: 0,
        attempts: 0,
      };
    }

    let attempt = 0;
    while (attempt < this.policy.maxExportRetries) {
      attempt++;
      try {
        await exporter.export(kept);
        return {
          submitted: spans.length,
          sampled: kept.length,
          exported: kept.length,
          deadLettered: 0,
          attempts: attempt,
        };
      } catch (error) {
        const retryable =
          error instanceof TransientSpanExportError ||
          (error as { retryable?: boolean })?.retryable === true;

        if (retryable && attempt < this.policy.maxExportRetries) {
          await this.sleep(this.policy.exportRetryDelayMs * attempt);
          continue;
        }

        const deadLettered = this.enqueueDeadLetter(kept);
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Span batch export failed after ${attempt} attempts; buffered ${deadLettered} spans: ${message}`,
        );
        return {
          submitted: spans.length,
          sampled: kept.length,
          exported: 0,
          deadLettered,
          attempts: attempt,
          error: message,
        };
      }
    }

    /* istanbul ignore next */
    return {
      submitted: spans.length,
      sampled: kept.length,
      exported: 0,
      deadLettered: 0,
      attempts: attempt,
    };
  }

  drainDeadLetters(actor: ObservabilityActor): TraceSpanRecord[] {
    this.assertAdmin(actor);
    const items = [...this.deadLetterBuffer];
    this.deadLetterBuffer.length = 0;
    return items;
  }

  private evaluateSampling(span: TraceSpanRecord): {
    sampled: boolean;
    reason: SamplingDecisionReason;
    rate: number;
  } {
    if (this.policy.alwaysSampleErrors && span.status === "ERROR") {
      return { sampled: true, reason: "error_override", rate: 1 };
    }

    if (
      typeof span.durationMs === "number" &&
      span.durationMs >= this.policy.slowThresholdMs
    ) {
      return { sampled: true, reason: "latency_override", rate: 1 };
    }

    if (span.priority === "high") {
      return { sampled: true, reason: "high_priority", rate: 1 };
    }

    let rate = this.policy.defaultSampleRate;
    let reason: SamplingDecisionReason = "default_rate";

    if (span.route && span.route in this.policy.routeSampleRates) {
      rate = this.policy.routeSampleRates[span.route];
      reason = "route_rule";
    } else if (span.service && span.service in this.policy.serviceSampleRates) {
      rate = this.policy.serviceSampleRates[span.service];
      reason = "service_rule";
    } else if (span.priority === "low") {
      rate = this.policy.lowPrioritySampleRate;
      reason = "low_priority_rule";
    }

    const bucket = deterministicTraceBucket(span.traceId || span.spanId);
    return {
      sampled: bucket < rate,
      reason,
      rate,
    };
  }

  private scrubObject(
    obj: Record<string, unknown>,
    depth: number,
    seen: WeakSet<object>,
    summary: ScrubAuditSummary,
  ): Record<string, unknown> {
    if (depth > this.policy.maxAttributeDepth) {
      summary.truncatedCount++;
      return { _truncated: "[MAX_DEPTH_EXCEEDED]" };
    }
    if (seen.has(obj)) {
      summary.truncatedCount++;
      return { _circular: "[CIRCULAR_REF]" };
    }
    seen.add(obj);

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (this.isSensitiveKey(key)) {
        out[key] = REDACTED_VALUE;
        summary.redactedKeyCount++;
        continue;
      }
      out[key] = this.scrubValue(key, value, depth + 1, seen, summary);
    }
    seen.delete(obj);
    return out;
  }

  private scrubValue(
    key: string,
    value: unknown,
    depth: number,
    seen: WeakSet<object>,
    summary: ScrubAuditSummary,
  ): unknown {
    if (value === null || value === undefined) return value;

    if (typeof value === "string") {
      return this.scrubString(key, value, summary);
    }

    if (Array.isArray(value)) {
      if (depth > this.policy.maxAttributeDepth) {
        summary.truncatedCount++;
        return "[MAX_DEPTH_EXCEEDED]";
      }
      return value.map((item) =>
        this.scrubValue(key, item, depth + 1, seen, summary),
      );
    }

    if (typeof value === "object") {
      return this.scrubObject(
        value as Record<string, unknown>,
        depth,
        seen,
        summary,
      );
    }

    return value;
  }

  private scrubString(
    key: string,
    raw: string,
    summary: ScrubAuditSummary,
  ): string {
    try {
      let current = raw;
      for (const pattern of PII_VALUE_PATTERNS) {
        pattern.regex.lastIndex = 0;
        const replaced =
          pattern.name === "sensitive_query_param"
            ? current.replace(pattern.regex, `$1${REDACTED_VALUE}`)
            : current.replace(pattern.regex, REDACTED_VALUE);
        if (replaced !== current) {
          summary.redactedPatternCount++;
          current = replaced;
        }
      }

      if (this.customValueHook) {
        current = this.customValueHook(key, current);
      }

      if (current.length > this.policy.maxAttributeStringLength) {
        summary.truncatedCount++;
        return `${current.slice(0, this.policy.maxAttributeStringLength)}...[TRUNCATED]`;
      }
      return current;
    } catch {
      // Fail-closed: never leak raw string if scrubbing fails
      summary.failClosedCount++;
      return SCRUB_ERROR_VALUE;
    }
  }

  private isSensitiveKey(key: string): boolean {
    const normalized = normalizeKey(key);
    if (MANDATORY_HARD_PII_KEYS.has(normalized)) return true;

    // Match dotted/nested suffixes such as `user.email` or `http.header.authorization`
    const segments = normalized.split("_").filter(Boolean);
    for (const hardKey of MANDATORY_HARD_PII_KEYS) {
      if (
        normalized === hardKey ||
        normalized.endsWith(`_${hardKey}`) ||
        segments.includes(hardKey)
      ) {
        return true;
      }
    }

    for (const extra of this.policy.extraRedactedKeys) {
      const normExtra = normalizeKey(extra);
      if (normalized === normExtra || normalized.endsWith(`_${normExtra}`)) {
        return true;
      }
    }

    return false;
  }

  private enqueueDeadLetter(spans: TraceSpanRecord[]): number {
    for (const span of spans) {
      if (this.deadLetterBuffer.length >= this.policy.maxDeadLetterSize) {
        this.deadLetterBuffer.shift();
      }
      this.deadLetterBuffer.push(span);
    }
    return spans.length;
  }

  private assertAdmin(actor: ObservabilityActor): void {
    if (!actor || !actor.scopes.includes("observability:admin")) {
      throw new ObservabilityAuthorizationError(
        `Actor '${actor?.actorId ?? "unknown"}' lacks 'observability:admin' scope`,
      );
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
