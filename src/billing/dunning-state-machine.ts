import {
  quotePlanChange,
  type PlanChangeInput,
  type ProrationQuote,
} from "./billing-proration";

export type DunningInvoiceState =
  | "OPEN"
  | "RETRY_SCHEDULED"
  | "PAST_DUE"
  | "SUSPENDED"
  | "PAID"
  | "VOIDED";

export type BillingActorRole = "USER" | "BILLING_ADMIN" | "SYSTEM";

export interface BillingActor {
  id: string;
  role: BillingActorRole;
}

export interface DunningInvoice {
  invoiceId: string;
  accountId: string;
  state: DunningInvoiceState;
  amountCents: number;
  proration: ProrationQuote;
  attemptCount: number;
  maxRetries: number;
  nextRetryAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  alreadyProcessed?: boolean;
}

export interface CollectionAttemptOutcome {
  paid: boolean;
  retryable?: boolean;
  errorMessage?: string;
}

export class DunningValidationError extends Error {
  readonly code = "DUNNING_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "DunningValidationError";
  }
}

export class DunningStateError extends Error {
  readonly code = "DUNNING_STATE_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "DunningStateError";
  }
}

export class DunningAuthorizationError extends Error {
  readonly code = "DUNNING_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "DunningAuthorizationError";
  }
}

export class DunningStateMachineService {
  private readonly invoices = new Map<string, DunningInvoice>();
  private readonly idempotency = new Map<string, DunningInvoice>();
  private seq = 0;

  createProratedInvoice(
    actor: BillingActor,
    accountId: string,
    planChange: PlanChangeInput,
    options: { maxRetries?: number; idempotencyKey?: string } = {},
    now: Date = new Date(),
  ): DunningInvoice {
    if (!["BILLING_ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new DunningAuthorizationError("Only billing admins or system may create prorated dunning invoices");
    }
    const cleanAccount = accountId?.trim();
    if (!cleanAccount) throw new DunningValidationError("accountId is required");
    const maxRetries = options.maxRetries ?? 3;
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > 10) {
      throw new DunningValidationError("maxRetries must be an integer between 1 and 10");
    }

    const idemKey = options.idempotencyKey?.trim()
      ? `create:${cleanAccount}:${options.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.idempotency.has(idemKey)) {
      return { ...this.idempotency.get(idemKey)!, alreadyProcessed: true };
    }

    const proration = quotePlanChange(planChange);
    this.seq += 1;
    const invoiceId = `inv-dun-${this.seq}`;
    const iso = now.toISOString();
    const isSettled = proration.netAmountCents <= 0;

    const invoice: DunningInvoice = {
      invoiceId,
      accountId: cleanAccount,
      state: isSettled ? "PAID" : "OPEN",
      amountCents: proration.netAmountCents,
      proration,
      attemptCount: 0,
      maxRetries,
      nextRetryAt: null,
      lastError: null,
      createdAt: iso,
      updatedAt: iso,
      paidAt: isSettled ? iso : null,
    };
    this.invoices.set(invoiceId, invoice);
    if (idemKey) this.idempotency.set(idemKey, invoice);
    return { ...invoice, alreadyProcessed: false };
  }

  async attemptCollection(
    actor: BillingActor,
    invoiceId: string,
    executor: () => Promise<CollectionAttemptOutcome>,
    options: { baseBackoffMs?: number; idempotencyKey?: string } = {},
    now: Date = new Date(),
  ): Promise<DunningInvoice> {
    if (!["BILLING_ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new DunningAuthorizationError("Only billing admins or system may attempt invoice collection");
    }

    const idemKey = options.idempotencyKey?.trim()
      ? `collect:${invoiceId}:${options.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.idempotency.has(idemKey)) {
      return { ...this.idempotency.get(idemKey)!, alreadyProcessed: true };
    }

    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new DunningValidationError(`Unknown invoiceId: ${invoiceId}`);
    if (inv.state === "PAID" || inv.state === "VOIDED" || inv.state === "SUSPENDED") {
      throw new DunningStateError(`Cannot collect invoice ${invoiceId} in state ${inv.state}`);
    }

    const outcome = await executor();
    const iso = now.toISOString();
    inv.attemptCount += 1;
    inv.updatedAt = iso;

    if (outcome.paid) {
      inv.state = "PAID";
      inv.paidAt = iso;
      inv.nextRetryAt = null;
      inv.lastError = null;
    } else {
      inv.lastError = outcome.errorMessage ?? "payment_failed";
      const retryable = outcome.retryable !== false;
      if (!retryable) {
        inv.state = "PAST_DUE";
        inv.nextRetryAt = null;
      } else if (inv.attemptCount >= inv.maxRetries) {
        inv.state = "SUSPENDED";
        inv.nextRetryAt = null;
      } else {
        const baseBackoffMs = options.baseBackoffMs ?? 60_000;
        const delayMs = baseBackoffMs * 2 ** (inv.attemptCount - 1);
        inv.state = "RETRY_SCHEDULED";
        inv.nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
      }
    }

    if (idemKey) this.idempotency.set(idemKey, { ...inv });
    return { ...inv, alreadyProcessed: false };
  }

  voidInvoice(actor: BillingActor, invoiceId: string, reason: string, now: Date = new Date()): DunningInvoice {
    if (!["BILLING_ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new DunningAuthorizationError("Only billing admins or system may void invoices");
    }
    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new DunningValidationError(`Unknown invoiceId: ${invoiceId}`);
    if (inv.state === "PAID" || inv.state === "VOIDED") {
      throw new DunningStateError(`Cannot void invoice ${invoiceId} in state ${inv.state}`);
    }
    inv.state = "VOIDED";
    inv.lastError = reason;
    inv.nextRetryAt = null;
    inv.updatedAt = now.toISOString();
    return { ...inv };
  }
}
