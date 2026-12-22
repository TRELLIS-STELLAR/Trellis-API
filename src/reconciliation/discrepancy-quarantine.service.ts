const SCALE = 7n;
const SCALE_FACTOR = 10n ** SCALE;

export type ReconciliationActorRole = "USER" | "RECONCILIATION_OPERATOR" | "ADMIN" | "SYSTEM";

export interface ReconciliationActor {
  id: string;
  role: ReconciliationActorRole;
}

export interface LedgerComparisonEntry {
  accountId: string;
  referenceId: string;
  expectedAmount: string;
  observedAmount: string | null;
}

export type DiscrepancyKind =
  | "NONE"
  | "MINOR_VARIANCE"
  | "CRITICAL_DISCREPANCY"
  | "MISSING_LEDGER_ENTRY"
  | "UNEXPECTED_LEDGER_ENTRY";

export interface QuarantineRecord {
  quarantineId: string;
  accountId: string;
  referenceId: string;
  kind: DiscrepancyKind;
  varianceAmount: string;
  state: "QUARANTINED" | "RELEASED";
  createdAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  resolutionNote: string | null;
}

export interface DiscrepancyDetectionReport {
  runId: string;
  alreadyProcessed: boolean;
  checkedCount: number;
  discrepancyCount: number;
  quarantinedCount: number;
  quarantines: QuarantineRecord[];
}

export class DiscrepancyValidationError extends Error {
  readonly code = "DISCREPANCY_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "DiscrepancyValidationError";
  }
}

export class QuarantineStateError extends Error {
  readonly code = "QUARANTINE_STATE_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "QuarantineStateError";
  }
}

export class QuarantineAuthorizationError extends Error {
  readonly code = "QUARANTINE_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "QuarantineAuthorizationError";
  }
}

function toStroops(value: string): bigint {
  const normalized = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new DiscrepancyValidationError(`Invalid ledger amount: ${value}`);
  }
  const [whole, fraction = ""] = normalized.split(".");
  return BigInt(whole) * SCALE_FACTOR + BigInt(fraction.padEnd(Number(SCALE), "0").slice(0, Number(SCALE)));
}

function fromStroops(units: bigint): string {
  const whole = units / SCALE_FACTOR;
  const fraction = (units % SCALE_FACTOR).toString().padStart(Number(SCALE), "0");
  return `${whole}.${fraction}`;
}

export class DiscrepancyQuarantineService {
  private readonly quarantinesById = new Map<string, QuarantineRecord>();
  private readonly activeByAccount = new Map<string, Set<string>>();
  private readonly runCache = new Map<string, DiscrepancyDetectionReport>();
  private seq = 0;

  isAccountQuarantined(accountId: string): boolean {
    const set = this.activeByAccount.get(accountId);
    return !!set && set.size > 0;
  }

  detectAndQuarantine(
    actor: ReconciliationActor,
    entries: readonly LedgerComparisonEntry[],
    options: { quarantineThreshold?: string; idempotencyKey?: string } = {},
    now: Date = new Date(),
  ): DiscrepancyDetectionReport {
    if (!["RECONCILIATION_OPERATOR", "ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new QuarantineAuthorizationError("Only reconciliation operators, admins, or system may run discrepancy detection");
    }
    if (!Array.isArray(entries)) {
      throw new DiscrepancyValidationError("entries must be an array");
    }
    const threshold = toStroops(options.quarantineThreshold ?? "1.0000000");

    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.runCache.has(idemKey)) {
      return { ...this.runCache.get(idemKey)!, alreadyProcessed: true };
    }

    const created: QuarantineRecord[] = [];
    let discrepancyCount = 0;

    for (const entry of entries) {
      const accountId = entry.accountId?.trim();
      const referenceId = entry.referenceId?.trim();
      if (!accountId || !referenceId) {
        throw new DiscrepancyValidationError("Each entry must include accountId and referenceId");
      }

      const expected = toStroops(entry.expectedAmount);
      let kind: DiscrepancyKind = "NONE";
      let variance = 0n;

      if (entry.observedAmount === null) {
        kind = "MISSING_LEDGER_ENTRY";
        variance = expected;
      } else {
        const observed = toStroops(entry.observedAmount);
        variance = expected >= observed ? expected - observed : observed - expected;
        if (expected === 0n && observed > 0n) {
          kind = "UNEXPECTED_LEDGER_ENTRY";
        } else if (variance > threshold) {
          kind = "CRITICAL_DISCREPANCY";
        } else if (variance > 0n) {
          kind = "MINOR_VARIANCE";
        }
      }

      if (kind !== "NONE") {
        discrepancyCount += 1;
      }

      const shouldQuarantine =
        kind === "CRITICAL_DISCREPANCY" ||
        kind === "MISSING_LEDGER_ENTRY" ||
        kind === "UNEXPECTED_LEDGER_ENTRY";

      if (shouldQuarantine) {
        this.seq += 1;
        const quarantineId = `quar-${this.seq}`;
        const rec: QuarantineRecord = {
          quarantineId,
          accountId,
          referenceId,
          kind,
          varianceAmount: fromStroops(variance),
          state: "QUARANTINED",
          createdAt: now.toISOString(),
          releasedAt: null,
          releasedBy: null,
          resolutionNote: null,
        };
        this.quarantinesById.set(quarantineId, rec);
        if (!this.activeByAccount.has(accountId)) {
          this.activeByAccount.set(accountId, new Set());
        }
        this.activeByAccount.get(accountId)!.add(quarantineId);
        created.push(rec);
      }
    }

    const report: DiscrepancyDetectionReport = {
      runId: idemKey ?? `run-${now.getTime()}-${this.seq}`,
      alreadyProcessed: false,
      checkedCount: entries.length,
      discrepancyCount,
      quarantinedCount: created.length,
      quarantines: created,
    };
    if (idemKey) this.runCache.set(idemKey, report);
    return report;
  }

  releaseQuarantine(
    actor: ReconciliationActor,
    quarantineId: string,
    resolutionNote: string,
    now: Date = new Date(),
  ): QuarantineRecord {
    if (!["RECONCILIATION_OPERATOR", "ADMIN"].includes(actor.role)) {
      throw new QuarantineAuthorizationError("Only reconciliation operators or admins may release quarantines");
    }
    const rec = this.quarantinesById.get(quarantineId);
    if (!rec) {
      throw new QuarantineStateError(`Unknown quarantineId: ${quarantineId}`);
    }
    if (rec.state !== "QUARANTINED") {
      throw new QuarantineStateError(`Quarantine ${quarantineId} is already ${rec.state}`);
    }
    rec.state = "RELEASED";
    rec.releasedAt = now.toISOString();
    rec.releasedBy = actor.id;
    rec.resolutionNote = resolutionNote;

    const set = this.activeByAccount.get(rec.accountId);
    set?.delete(quarantineId);
    return { ...rec };
  }

  async reconcileWithRetry(
    actor: ReconciliationActor,
    fetchEntries: () => Promise<LedgerComparisonEntry[]>,
    options: { quarantineThreshold?: string; idempotencyKey?: string; maxAttempts?: number } = {},
  ): Promise<DiscrepancyDetectionReport> {
    const maxAttempts = options.maxAttempts ?? 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const entries = await fetchEntries();
        return this.detectAndQuarantine(actor, entries, options);
      } catch (err) {
        if (err instanceof QuarantineAuthorizationError || err instanceof DiscrepancyValidationError) {
          throw err;
        }
        lastError = err;
      }
    }
    throw lastError;
  }
}
