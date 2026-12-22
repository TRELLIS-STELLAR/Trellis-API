import { Injectable, NotFoundException, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import {
  billingEstimatedChargesCents,
  billingProrationNetCents,
  billingUsageUnits,
} from "../config/metrics";
import {
  addBillingMonth,
  ProrationDirection,
  ProrationLineItem,
  ProrationQuote,
  quotePlanChange,
} from "./billing-proration";
import {
  DomainInvariants,
  enforceInvariant,
} from "../common/invariants/domain-invariants";
import { BillingAuditRecord } from "./entities/billing-audit-record.entity";
import { BillingSubscription } from "./entities/billing-subscription.entity";
import { BillingUsageRecord } from "./entities/billing-usage-record.entity";

export interface BillingPlan {
  id: string;
  name: string;
  monthlyPriceCents: number;
  includedUnits: number;
  unitPriceCents: number;
}

export interface UsageRecord {
  accountId: string;
  metric: string;
  quantity: number;
  tokenizedAccessId?: string;
  idempotencyKey?: string;
  recordedAt: string;
}

export interface InvoicePreview {
  accountId: string;
  planId: string;
  periodStart: string;
  periodEnd: string;
  subtotalCents: number;
  currency: "usd";
  lineItems: Array<{
    description: string;
    quantity: number;
    unitPriceCents: number;
    amountCents: number;
  }>;
}

export interface BillingCycle {
  cycleStart: string;
  cycleEnd: string;
}

export interface BillingAuditEntry {
  id: string;
  accountId: string;
  fromPlanId: string;
  toPlanId: string;
  direction: ProrationDirection;
  effectiveAt: string;
  cycleStart: string;
  cycleEnd: string;
  totalCycleDays: number;
  remainingDays: number;
  remainingFraction: number;
  unusedCreditCents: number;
  newPlanChargeCents: number;
  netAmountCents: number;
  currency: "usd";
  lineItems: ProrationLineItem[];
  recordedAt: string;
}

export interface PlanChangeResult {
  accountId: string;
  plan: BillingPlan;
  previousPlan: BillingPlan;
  proration: ProrationQuote;
  billingCycle: BillingCycle;
  /** Credit carried on the account and offset against the next invoice. */
  creditBalanceCents: number;
}

export interface BillingRolloverResult {
  accountId: string;
  closedCycle: BillingCycle;
  nextCycle: BillingCycle;
  creditBalanceCents: number;
  /** Credit that expired with the cycle it was issued in. */
  writtenOffCreditCents: number;
  plan: BillingPlan;
}

export interface SetPlanOptions {
  /** Instant the tier takes effect; defaults to the service clock. */
  at?: Date;
  /** Anchors the first billing cycle, e.g. to align to a calendar month. */
  cycleStart?: Date;
}

export interface StripeUsageExport {
  customer: string;
  items: Array<{
    price: string;
    quantity: number;
    timestamp: string;
    metadata?: { tokenizedAccessId: string };
  }>;
}

const PLANS: BillingPlan[] = [
  {
    id: "free",
    name: "Free",
    monthlyPriceCents: 0,
    includedUnits: 100,
    unitPriceCents: 0,
  },
  {
    id: "starter",
    name: "Starter",
    monthlyPriceCents: 1900,
    includedUnits: 10000,
    unitPriceCents: 1,
  },
  {
    id: "growth",
    name: "Growth",
    monthlyPriceCents: 9900,
    includedUnits: 100000,
    unitPriceCents: 1,
  },
];

/**
 * Per-account subscription state. The billing cycle is anchored on first
 * activation (or on the caller-supplied anchor) and only ever moves forward in
 * whole calendar months, so the same window is used for every proration
 * decision taken inside that cycle.
 */
interface AccountSubscription {
  planId: string;
  cycleStart: Date;
  cycleEnd: Date;
  /** Unspent credit from mid-cycle downgrades, in cents. */
  creditBalanceCents: number;
  /** Cycle the outstanding credit was issued in; credits do not outlive it. */
  creditCycleStart: Date | null;
  creditCycleEnd: Date | null;
}

@Injectable()
export class BillingService {
  constructor(
    @Optional() private readonly clock: () => Date = () => new Date(),
    @Optional()
    @InjectRepository(BillingSubscription)
    private readonly subscriptionsRepo?: Repository<BillingSubscription>,
    @Optional()
    @InjectRepository(BillingUsageRecord)
    private readonly usageRepo?: Repository<BillingUsageRecord>,
    @Optional()
    @InjectRepository(BillingAuditRecord)
    private readonly auditRepo?: Repository<BillingAuditRecord>,
  ) {}

  private get subscriptions(): Repository<BillingSubscription> {
    if (!this.subscriptionsRepo) {
      throw new Error("BillingSubscription repository is not configured");
    }
    return this.subscriptionsRepo;
  }

  private get usage(): Repository<BillingUsageRecord> {
    if (!this.usageRepo) {
      throw new Error("BillingUsageRecord repository is not configured");
    }
    return this.usageRepo;
  }

  private get auditTrail(): Repository<BillingAuditRecord> {
    if (!this.auditRepo) {
      throw new Error("BillingAuditRecord repository is not configured");
    }
    return this.auditRepo;
  }

  getPlans(): BillingPlan[] {
    return PLANS.map((plan) => ({ ...plan }));
  }

  /**
   * Switch an account's tier, valuing the transition against the unused part of
   * the active billing cycle (issue #82).
   *
   * The tier always changes immediately — the account gets the new plan's
   * entitlements — but the money is settled by proration: the unused prepaid
   * value on the old tier is credited, the remaining time on the new tier is
   * charged, and both land in the audit trail with their own line items.
   */
  async setPlan(
    accountId: string,
    planId: string,
    options: SetPlanOptions = {},
  ): Promise<PlanChangeResult> {
    const plan = this.findPlan(planId);
    const at = options.at ?? this.clock();
    const previousPlan = await this.getPlan(accountId);
    const existing = await this.subscriptions.findOne({
      where: { accountId },
    });
    const isFirstSubscription = !existing;
    const subscription = await this.ensureSubscription(
      accountId,
      at,
      options.cycleStart,
    );

    const proration = quotePlanChange({
      fromPlanId: previousPlan.id,
      toPlanId: plan.id,
      fromPriceCents: previousPlan.monthlyPriceCents,
      toPriceCents: plan.monthlyPriceCents,
      fromPlanName: previousPlan.name,
      toPlanName: plan.name,
      cycleStart: subscription.cycleStart,
      cycleEnd: subscription.cycleEnd,
      effectiveAt: at,
      isFirstSubscription,
    });

    // Settle on a copy and check the entitlement transition before anything is
    // committed, so a violation leaves the account exactly as it was.
    const next: AccountSubscription = { ...subscription, planId: plan.id };
    this.applyProrationToSubscription(next, proration);
    try {
      enforceInvariant(() =>
        DomainInvariants.assertBalanceTransition({
          subject: `credit of ${accountId}`,
          before: subscription.creditBalanceCents,
          after: next.creditBalanceCents,
          integral: true,
        }),
      );
    } catch (error) {
      if (isFirstSubscription) {
        await this.subscriptions.delete({ accountId });
      }
      throw error;
    }
    Object.assign(subscription, next);
    await this.subscriptions.save(this.toSubscriptionEntity(accountId, next));

    // Every plan change is written to the ledger — an activation included,
    // since that is the first money the account is charged — but re-submitting
    // the tier an account is already on moves no money and is not recorded, so
    // a client retry cannot pad the trail with no-op entries.
    if (proration.direction !== "unchanged") {
      await this.recordAuditEntry(accountId, proration);
    }

    billingProrationNetCents.inc(
      { direction: proration.direction },
      Math.abs(proration.netAmountCents),
    );

    return {
      accountId,
      plan: { ...plan },
      previousPlan: { ...previousPlan },
      proration,
      billingCycle: this.toBillingCycle(subscription),
      creditBalanceCents: subscription.creditBalanceCents,
    };
  }

  async getPlan(accountId: string): Promise<BillingPlan> {
    const subscription = await this.subscriptions.findOne({
      where: { accountId },
    });
    return this.findPlan(subscription?.planId ?? "free");
  }

  async getBillingCycle(accountId: string): Promise<BillingCycle | null> {
    const subscription = await this.subscriptions.findOne({
      where: { accountId },
    });
    return subscription ? this.toBillingCycle(subscription) : null;
  }

  /** Unspent proration credit available to offset the next invoice. */
  async getCreditBalanceCents(accountId: string): Promise<number> {
    const subscription = await this.subscriptions.findOne({
      where: { accountId },
    });
    return subscription?.creditBalanceCents ?? 0;
  }

  /** Plan-change audit entries, oldest first. */
  async getProrationHistory(accountId: string): Promise<BillingAuditEntry[]> {
    const entries = await this.auditTrail.find({
      where: { accountId },
      order: { recordedAt: "ASC", id: "ASC" },
    });
    return entries.map((entry) => this.toAuditEntry(entry));
  }

  /**
   * Close a lapsed billing cycle and open the next one. Credit that the account
   * never spent is written off, because a proration credit only ever applies to
   * the cycle it was issued in — the unused part of the tier the customer gave
   * up. Returns `null` while the current cycle is still running, so a scheduler
   * can call this freely.
   */
  async rolloverBillingCycle(
    accountId: string,
    at = this.clock(),
  ): Promise<BillingRolloverResult | null> {
    const subscription = await this.subscriptions.findOne({
      where: { accountId },
    });
    if (!subscription || at.getTime() < subscription.cycleEnd.getTime()) {
      return null;
    }

    const writtenOffCreditCents = subscription.creditBalanceCents;
    subscription.creditBalanceCents = 0;
    subscription.creditCycleStart = null;
    subscription.creditCycleEnd = null;

    const closedCycle = this.toBillingCycle(subscription);
    subscription.cycleStart = subscription.cycleEnd;
    subscription.cycleEnd = addBillingMonth(subscription.cycleStart);
    await this.subscriptions.save(subscription);

    return {
      accountId,
      closedCycle,
      nextCycle: this.toBillingCycle(subscription),
      creditBalanceCents: subscription.creditBalanceCents,
      writtenOffCreditCents,
      plan: { ...(await this.getPlan(accountId)) },
    };
  }

  async recordUsage(
    accountId: string,
    input: Omit<UsageRecord, "accountId" | "recordedAt">,
  ): Promise<UsageRecord> {
    const idempotencyKey = input.idempotencyKey ?? null;
    if (idempotencyKey) {
      const existing = await this.usage.findOne({
        where: { accountId, idempotencyKey },
      });
      if (existing) {
        return this.toUsageRecord(existing);
      }
    }

    const recordedAt = new Date().toISOString();
    const entity = this.usage.create({
      accountId,
      metric: input.metric,
      quantity: input.quantity,
      tokenizedAccessId: input.tokenizedAccessId ?? null,
      idempotencyKey,
      recordedAt,
    });
    try {
      await this.usage.save(entity);
    } catch (error) {
      // A concurrent request may have inserted the same idempotency key first;
      // the unique constraint is the source of truth, so return that record.
      if (idempotencyKey && this.isUniqueViolation(error)) {
        const existing = await this.usage.findOne({
          where: { accountId, idempotencyKey },
        });
        if (existing) {
          return this.toUsageRecord(existing);
        }
      }
      throw error;
    }

    billingUsageUnits.inc(
      { plan: (await this.getPlan(accountId)).id, metric: input.metric },
      input.quantity,
    );
    return this.toUsageRecord(entity);
  }

  async getUsage(accountId: string): Promise<UsageRecord[]> {
    const records = await this.usage.find({
      where: { accountId },
      order: { recordedAt: "ASC", id: "ASC" },
    });
    return records.map((record) => this.toUsageRecord(record));
  }

  async createInvoicePreview(
    accountId: string,
    periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    periodEnd = new Date(),
  ): Promise<InvoicePreview> {
    const plan = await this.getPlan(accountId);
    const units = (await this.getUsage(accountId))
      .filter((record) => {
        const timestamp = new Date(record.recordedAt).getTime();
        return (
          timestamp >= periodStart.getTime() && timestamp <= periodEnd.getTime()
        );
      })
      .reduce((total, record) => total + record.quantity, 0);
    const overage = Math.max(0, units - plan.includedUnits);
    const overageCents = overage * plan.unitPriceCents;
    const chargeCents = plan.monthlyPriceCents + overageCents;
    const lineItems = [
      {
        description: `${plan.name} monthly plan`,
        quantity: 1,
        unitPriceCents: plan.monthlyPriceCents,
        amountCents: plan.monthlyPriceCents,
      },
      ...(overage > 0
        ? [
            {
              description: "Metered usage overage",
              quantity: overage,
              unitPriceCents: plan.unitPriceCents,
              amountCents: overageCents,
            },
          ]
        : []),
    ];

    // A downgrade issued mid-cycle leaves credit on the account. Show it as a
    // negative line item, capped at the amount owed, so a preview can never
    // total below zero and never promises credit the customer has not earned.
    const applicableCreditCents = Math.min(
      await this.applicableCreditCents(accountId, periodEnd),
      Math.max(chargeCents, 0),
    );
    if (applicableCreditCents > 0) {
      lineItems.push({
        description: "Prorated plan credit",
        quantity: 1,
        unitPriceCents: -applicableCreditCents,
        amountCents: -applicableCreditCents,
      });
    }

    const subtotalCents = lineItems.reduce(
      (total, item) => total + item.amountCents,
      0,
    );
    billingEstimatedChargesCents.set({ plan: plan.id }, subtotalCents);
    return {
      accountId,
      planId: plan.id,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      subtotalCents,
      currency: "usd",
      lineItems,
    };
  }

  exportUsage(
    accountId: string,
    format: "stripe",
  ): Promise<StripeUsageExport>;
  exportUsage(accountId: string, format: "csv"): Promise<string>;
  exportUsage(
    accountId: string,
    format: "csv" | "stripe",
  ): Promise<StripeUsageExport | string>;
  async exportUsage(
    accountId: string,
    format: "csv" | "stripe",
  ): Promise<StripeUsageExport | string> {
    const records = await this.getUsage(accountId);
    if (format === "stripe") {
      return {
        customer: accountId,
        items: records.map((record) => ({
          price: `metered_${record.metric}`,
          quantity: record.quantity,
          timestamp: record.recordedAt,
          metadata: record.tokenizedAccessId
            ? { tokenizedAccessId: record.tokenizedAccessId }
            : undefined,
        })),
      };
    }

    const rows = ["account_id,metric,quantity,recorded_at,tokenized_access_id"];
    rows.push(
      ...records.map((record) =>
        [
          accountId,
          record.metric,
          record.quantity,
          record.recordedAt,
          record.tokenizedAccessId ?? "",
        ]
          .map((value) => this.csv(value))
          .join(","),
      ),
    );
    return rows.join("\n");
  }

  private findPlan(planId: string): BillingPlan {
    const plan = PLANS.find((candidate) => candidate.id === planId);
    if (!plan) throw new NotFoundException(`Unknown billing plan: ${planId}`);
    return plan;
  }

  private async ensureSubscription(
    accountId: string,
    at: Date,
    cycleStart?: Date,
  ): Promise<AccountSubscription> {
    const existing = await this.subscriptions.findOne({
      where: { accountId },
    });
    if (existing) return existing;

    // A first activation opens the first cycle. The anchor is either supplied by
    // the caller (to line cycles up with calendar months) or is the activation
    // instant itself.
    const start = cycleStart ?? at;
    const subscription: AccountSubscription = {
      planId: "free",
      cycleStart: start,
      cycleEnd: addBillingMonth(start),
      creditBalanceCents: 0,
      creditCycleStart: null,
      creditCycleEnd: null,
    };
    await this.subscriptions.save(
      this.toSubscriptionEntity(accountId, subscription),
    );
    return subscription;
  }

  /**
   * Fold a proration quote into the account: a net charge is simply what the
   * customer owes, while a net credit is banked against the next invoice. The
   * credit is tagged with the cycle it was issued in so `rolloverBillingCycle`
   * can expire it instead of paying it out twice.
   */
  private applyProrationToSubscription(
    subscription: AccountSubscription,
    proration: ProrationQuote,
  ): void {
    if (proration.netAmountCents >= 0) return;

    const creditCents = Math.abs(proration.netAmountCents);
    const issuedInCurrentCycle =
      subscription.creditCycleStart &&
      subscription.creditCycleStart.getTime() ===
        subscription.cycleStart.getTime();

    // A credit carried in from an earlier cycle is replaced, not summed: the
    // old one expired when its cycle closed, so only the credit that belongs to
    // the live cycle may still be applied.
    subscription.creditBalanceCents = issuedInCurrentCycle
      ? subscription.creditBalanceCents + creditCents
      : creditCents;
    subscription.creditCycleStart = subscription.cycleStart;
    subscription.creditCycleEnd = subscription.cycleEnd;
  }

  /**
   * Credit still usable at `periodEnd`. Expired credit is dropped here rather
   * than silently offsetting an invoice it was never issued against.
   */
  private async applicableCreditCents(
    accountId: string,
    periodEnd: Date,
  ): Promise<number> {
    const subscription = await this.subscriptions.findOne({
      where: { accountId },
    });
    if (!subscription || subscription.creditBalanceCents <= 0) return 0;
    if (
      subscription.creditCycleEnd &&
      periodEnd.getTime() > subscription.creditCycleEnd.getTime()
    ) {
      return 0;
    }
    return subscription.creditBalanceCents;
  }

  private async recordAuditEntry(
    accountId: string,
    proration: ProrationQuote,
  ): Promise<BillingAuditEntry> {
    const recordedAt = this.clock().toISOString();
    const entry: BillingAuditEntry = {
      id: `${accountId}:${proration.effectiveAt}:${proration.toPlanId}:${recordedAt}`,
      accountId,
      fromPlanId: proration.fromPlanId,
      toPlanId: proration.toPlanId,
      direction: proration.direction,
      effectiveAt: proration.effectiveAt,
      cycleStart: proration.cycleStart,
      cycleEnd: proration.cycleEnd,
      totalCycleDays: proration.totalCycleDays,
      remainingDays: proration.remainingDays,
      remainingFraction: proration.remainingFraction,
      unusedCreditCents: proration.unusedCreditCents,
      newPlanChargeCents: proration.newPlanChargeCents,
      netAmountCents: proration.netAmountCents,
      currency: "usd",
      lineItems: proration.lineItems,
      recordedAt,
    };
    await this.auditTrail.save(
      this.auditTrail.create({
        ...entry,
        lineItems: JSON.stringify(entry.lineItems),
      }),
    );
    return entry;
  }

  private toBillingCycle(
    subscription: Pick<
      AccountSubscription,
      "cycleStart" | "cycleEnd"
    >,
  ): BillingCycle {
    return {
      cycleStart: subscription.cycleStart.toISOString(),
      cycleEnd: subscription.cycleEnd.toISOString(),
    };
  }

  private toSubscriptionEntity(
    accountId: string,
    subscription: AccountSubscription,
  ): BillingSubscription {
    return this.subscriptions.create({
      accountId,
      planId: subscription.planId,
      cycleStart: subscription.cycleStart,
      cycleEnd: subscription.cycleEnd,
      creditBalanceCents: subscription.creditBalanceCents,
      creditCycleStart: subscription.creditCycleStart,
      creditCycleEnd: subscription.creditCycleEnd,
    });
  }

  private toUsageRecord(entity: BillingUsageRecord): UsageRecord {
    return {
      accountId: entity.accountId,
      metric: entity.metric,
      quantity: entity.quantity,
      tokenizedAccessId: entity.tokenizedAccessId ?? undefined,
      idempotencyKey: entity.idempotencyKey ?? undefined,
      recordedAt: entity.recordedAt,
    };
  }

  private toAuditEntry(entity: BillingAuditRecord): BillingAuditEntry {
    return {
      id: entity.id,
      accountId: entity.accountId,
      fromPlanId: entity.fromPlanId,
      toPlanId: entity.toPlanId,
      direction: entity.direction as ProrationDirection,
      effectiveAt: entity.effectiveAt,
      cycleStart: entity.cycleStart,
      cycleEnd: entity.cycleEnd,
      totalCycleDays: entity.totalCycleDays,
      remainingDays: entity.remainingDays,
      remainingFraction: entity.remainingFraction,
      unusedCreditCents: entity.unusedCreditCents,
      newPlanChargeCents: entity.newPlanChargeCents,
      netAmountCents: entity.netAmountCents,
      currency: "usd",
      lineItems: JSON.parse(entity.lineItems) as ProrationLineItem[],
      recordedAt: entity.recordedAt,
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    const code = (error as { code?: string; driverError?: { code?: string } })
      ?.code ??
      (error as { driverError?: { code?: string } })?.driverError?.code;
    return code === "23505" || code === "ER_DUP_ENTRY" || code === "SQLITE_CONSTRAINT";
  }

  private csv(value: string | number): string {
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
}
