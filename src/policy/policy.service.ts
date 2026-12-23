import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomUUID } from "crypto";
import { simulatePolicyChange } from "./policy-simulation.rules";
import {
  OwnershipTransferRecord,
  OwnershipTransferStatus,
  PermissionDiffPreview,
  PermissionMatrix,
  PermissionMatrixValidationResult,
  PolicyDecision,
  PolicySimulationPreviewResult,
  PolicySimulationSnapshot,
  PolicyViolationCode,
  TradePolicyInput,
  TradeSide,
  TradingPolicy,
} from "./policy.types";

const DEFAULT_TRANSFER_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_TRANSFER_TTL_SECONDS = 30 * 24 * 60 * 60;
const PERMISSION_DIFF_ACTOR_ROLES = ["ADMIN", "MAINTAINER"] as const;
const PERMISSION_DIFF_REQUIRED_ARRAYS = ["actions", "roles", "grants"] as const;

export interface OwnershipTransferActor {
  id: string;
  role?: string;
}

export interface InitiateOwnershipTransferInput {
  resourceId: string;
  resourceType?: string;
  currentOwnerId: string;
  proposedOwnerId: string;
  idempotencyKey?: string;
  expiresInSeconds?: number;
  reason?: string;
  actor?: OwnershipTransferActor;
}

export interface OwnershipTransferAuditEvent {
  type:
    | "TRANSFER_INITIATED"
    | "TRANSFER_ACCEPTED"
    | "TRANSFER_REJECTED"
    | "TRANSFER_CANCELLED"
    | "TRANSFER_EXPIRED"
    | "TRANSFER_ACCESS_DENIED"
    | "TRANSFER_CONFLICT";
  transferId?: string;
  resourceId?: string;
  actorId?: string;
  at: string;
  detail?: string;
}

export interface PermissionDiffActor {
  id: string;
  role?: string;
}

const DEFAULT_TRADING_POLICY: TradingPolicy = {
  enabled: true,
  maxOrderAmount: 100_000,
  allowedSides: ["buy", "sell"],
};

@Injectable()
export class PolicyService {
  private readonly ownershipTransfers = new Map<string, OwnershipTransferRecord>();
  private readonly ownershipTransferIdempotency = new Map<string, string>();
  private readonly ownershipTransferAuditLog: OwnershipTransferAuditEvent[] = [];
  private readonly permissionMatrixSnapshots = new Map<string, PermissionMatrix>();

  constructor(@Optional() private readonly configService?: ConfigService) {}

  /**
   * Evaluates trade business rules in one place. The returned decision is safe
   * to expose to API clients and deliberately contains no account information.
   */
  evaluateTrade(input: TradePolicyInput): PolicyDecision {
    const policy = this.getTradingPolicy();

    if (!policy.enabled) {
      return this.reject("TRADING_DISABLED", "asset", "Trading is temporarily unavailable.");
    }

    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      return this.reject(
        "INVALID_TRADE_AMOUNT",
        "amount",
        "Trade amount must be greater than zero.",
      );
    }

    if (input.amount > policy.maxOrderAmount) {
      return this.reject(
        "TRADE_AMOUNT_LIMIT_EXCEEDED",
        "amount",
        `Trade amount exceeds the maximum allowed amount of ${policy.maxOrderAmount}.`,
        { limit: policy.maxOrderAmount },
      );
    }

    const asset = input.asset.trim().toUpperCase();
    if (policy.allowedAssets && !policy.allowedAssets.includes(asset)) {
      return this.reject(
        "ASSET_NOT_ALLOWED",
        "asset",
        "This asset is not available for trading.",
        { allowedValues: policy.allowedAssets },
      );
    }

    if (!policy.allowedSides.includes(input.side as TradeSide)) {
      return this.reject(
        "TRADE_SIDE_NOT_ALLOWED",
        "side",
        "This trade side is not available.",
        { allowedValues: policy.allowedSides },
      );
    }

    return { allowed: true };
  }

  getTradingPolicy(): TradingPolicy {
    const configuredLimit = this.configService?.get<number>(
      "TRADING_MAX_ORDER_AMOUNT",
      DEFAULT_TRADING_POLICY.maxOrderAmount,
    ) ?? DEFAULT_TRADING_POLICY.maxOrderAmount;
    const configuredAssets = this.readList("TRADING_ALLOWED_ASSETS");
    const configuredSides = this.readList("TRADING_ALLOWED_SIDES") as TradeSide[];

    return {
      enabled:
        this.configService?.get<boolean>(
          "TRADING_ENABLED",
          DEFAULT_TRADING_POLICY.enabled,
        ) ?? DEFAULT_TRADING_POLICY.enabled,
      maxOrderAmount:
        Number.isFinite(configuredLimit) && configuredLimit > 0
          ? configuredLimit
          : DEFAULT_TRADING_POLICY.maxOrderAmount,
      allowedAssets: configuredAssets.length ? configuredAssets : undefined,
      allowedSides: configuredSides.length
        ? configuredSides
        : DEFAULT_TRADING_POLICY.allowedSides,
    };
  }

  /**
   * Simulates a trading policy change against the currently configured trading
   * policy without mutating active state.
   */
  previewTradingPolicyChange(
    proposedPolicy: Partial<TradingPolicy>,
    options: {
      snapshot?: PolicySimulationSnapshot;
      asOf?: string;
      maxSnapshotAgeSeconds?: number;
    } = {},
  ): PolicySimulationPreviewResult<"trading"> {
    return simulatePolicyChange({
      domain: "trading",
      currentPolicy: this.getTradingPolicy(),
      proposedPolicy,
      snapshot: options.snapshot,
      asOf: options.asOf,
      maxSnapshotAgeSeconds: options.maxSnapshotAgeSeconds,
    });
  }

  /**
   * Initiates an ownership transfer. Self-transfers are rejected, and repeated
   * calls with the same idempotencyKey return the original record so clients can
   * safely retry after a network failure.
   */
  initiateOwnershipTransfer(
    input: InitiateOwnershipTransferInput,
    now: Date = new Date(),
  ): OwnershipTransferRecord {
    const resourceId = input.resourceId?.trim();
    const currentOwnerId = input.currentOwnerId?.trim();
    const proposedOwnerId = input.proposedOwnerId?.trim();

    if (!resourceId || !currentOwnerId || !proposedOwnerId) {
      throw new BadRequestException(
        "resourceId, currentOwnerId and proposedOwnerId are required.",
      );
    }

    if (currentOwnerId === proposedOwnerId) {
      throw new BadRequestException("Cannot transfer ownership to the current owner.");
    }

    if (input.idempotencyKey) {
      const existingId = this.ownershipTransferIdempotency.get(input.idempotencyKey);
      if (existingId) {
        const existing = this.ownershipTransfers.get(existingId);
        if (existing) {
          if (
            existing.resourceId !== resourceId ||
            existing.currentOwnerId !== currentOwnerId ||
            existing.proposedOwnerId !== proposedOwnerId
          ) {
            this.recordTransferAudit({
              type: "TRANSFER_CONFLICT",
              transferId: existing.id,
              resourceId,
              actorId: input.actor?.id,
              at: now.toISOString(),
              detail: "Idempotency key reused with different transfer payload.",
            });
            throw new ConflictException(
              "Idempotency key was already used for a different ownership transfer.",
            );
          }
          return existing;
        }
      }
    }

    const ttlSeconds = this.normalizeTransferTtl(input.expiresInSeconds);
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const record: OwnershipTransferRecord = {
      id: randomUUID(),
      resourceId,
      resourceType: input.resourceType,
      currentOwnerId,
      proposedOwnerId,
      status: OwnershipTransferStatus.PENDING,
      idempotencyKey: input.idempotencyKey,
      reason: input.reason,
      createdAt,
      updatedAt: createdAt,
      expiresAt,
    };

    this.ownershipTransfers.set(record.id, record);
    if (input.idempotencyKey) {
      this.ownershipTransferIdempotency.set(input.idempotencyKey, record.id);
    }

    this.recordTransferAudit({
      type: "TRANSFER_INITIATED",
      transferId: record.id,
      resourceId,
      actorId: input.actor?.id ?? currentOwnerId,
      at: createdAt,
    });

    return record;
  }

  /**
   * Accepts a pending transfer. Only the proposed owner may accept. Expired
   * transfers transition to EXPIRED and surface a 400 to the caller. Accepting
   * an already-accepted transfer is idempotent.
   */
  acceptOwnershipTransfer(
    transferId: string,
    actor: OwnershipTransferActor,
    now: Date = new Date(),
  ): OwnershipTransferRecord {
    const record = this.requireTransfer(transferId);

    if (record.status === OwnershipTransferStatus.ACCEPTED) {
      if (record.proposedOwnerId !== actor?.id) {
        this.denyTransferAccess(record, actor, now, "accept");
      }
      return record;
    }

    if (record.status !== OwnershipTransferStatus.PENDING) {
      throw new BadRequestException(
        `Ownership transfer cannot be accepted from status ${record.status}.`,
      );
    }

    if (record.proposedOwnerId !== actor?.id) {
      this.denyTransferAccess(record, actor, now, "accept");
    }

    if (this.isTransferExpired(record, now)) {
      this.transitionTransfer(record, OwnershipTransferStatus.EXPIRED, now, actor?.id);
      throw new BadRequestException("Ownership transfer has expired.");
    }

    this.transitionTransfer(record, OwnershipTransferStatus.ACCEPTED, now, actor?.id);
    return record;
  }

  /**
   * Rejects a pending transfer. Only the proposed owner may reject.
   */
  rejectOwnershipTransfer(
    transferId: string,
    actor: OwnershipTransferActor,
    now: Date = new Date(),
  ): OwnershipTransferRecord {
    const record = this.requireTransfer(transferId);

    if (record.status === OwnershipTransferStatus.REJECTED) {
      if (record.proposedOwnerId !== actor?.id) {
        this.denyTransferAccess(record, actor, now, "reject");
      }
      return record;
    }

    if (record.status !== OwnershipTransferStatus.PENDING) {
      throw new BadRequestException(
        `Ownership transfer cannot be rejected from status ${record.status}.`,
      );
    }

    if (record.proposedOwnerId !== actor?.id) {
      this.denyTransferAccess(record, actor, now, "reject");
    }

    if (this.isTransferExpired(record, now)) {
      this.transitionTransfer(record, OwnershipTransferStatus.EXPIRED, now, actor?.id);
      throw new BadRequestException("Ownership transfer has expired.");
    }

    this.transitionTransfer(record, OwnershipTransferStatus.REJECTED, now, actor?.id);
    return record;
  }

  /**
   * Cancels a pending transfer. Only the current owner may cancel. Cancelling an
   * already-cancelled transfer is idempotent.
   */
  cancelOwnershipTransfer(
    transferId: string,
    actor: OwnershipTransferActor,
    now: Date = new Date(),
  ): OwnershipTransferRecord {
    const record = this.requireTransfer(transferId);

    if (record.status === OwnershipTransferStatus.CANCELLED) {
      if (record.currentOwnerId !== actor?.id) {
        this.denyTransferAccess(record, actor, now, "cancel");
      }
      return record;
    }

    if (record.status !== OwnershipTransferStatus.PENDING) {
      throw new BadRequestException(
        `Ownership transfer cannot be cancelled from status ${record.status}.`,
      );
    }

    if (record.currentOwnerId !== actor?.id) {
      this.denyTransferAccess(record, actor, now, "cancel");
    }

    this.transitionTransfer(record, OwnershipTransferStatus.CANCELLED, now, actor?.id);
    return record;
  }

  /**
   * Batch sweep that expires every pending transfer whose expiry timestamp has
   * passed. Safe to call repeatedly; already-expired records are skipped.
   */
  expirePendingTransfers(now: Date = new Date()): OwnershipTransferRecord[] {
    const expired: OwnershipTransferRecord[] = [];
    for (const record of this.ownershipTransfers.values()) {
      if (
        record.status === OwnershipTransferStatus.PENDING &&
        this.isTransferExpired(record, now)
      ) {
        this.transitionTransfer(record, OwnershipTransferStatus.EXPIRED, now);
        expired.push(record);
      }
    }
    return expired;
  }

  getOwnershipTransfer(transferId: string): OwnershipTransferRecord | undefined {
    return this.ownershipTransfers.get(transferId);
  }

  listOwnershipTransfers(resourceId?: string): OwnershipTransferRecord[] {
    const all = Array.from(this.ownershipTransfers.values());
    return resourceId ? all.filter((t) => t.resourceId === resourceId) : all;
  }

  getOwnershipTransferAuditLog(): OwnershipTransferAuditEvent[] {
    return [...this.ownershipTransferAuditLog];
  }

  /**
   * Computes a permission-diff preview between the current and proposed
   * permission matrices without mutating active state. Only ADMIN and
   * MAINTAINER actors may request a preview. The preview is deterministic for a
   * given pair of matrices so it can be safely retried.
   */
  previewPermissionDiff(
    currentMatrix: PermissionMatrix,
    proposedMatrix: PermissionMatrix,
    actor: PermissionDiffActor,
  ): PermissionDiffPreview {
    if (!actor?.id || !actor.role || !PERMISSION_DIFF_ACTOR_ROLES.includes(actor.role as any)) {
      throw new ForbiddenException(
        "Only ADMIN or MAINTAINER actors may preview permission changes.",
      );
    }

    const currentValidation = this.validatePermissionMatrix(currentMatrix, "current");
    if (!currentValidation.valid) {
      throw new BadRequestException({
        message: "Invalid current permission matrix.",
        errors: currentValidation.errors,
      });
    }

    const proposedValidation = this.validatePermissionMatrix(proposedMatrix, "proposed");
    if (!proposedValidation.valid) {
      throw new BadRequestException({
        message: "Invalid proposed permission matrix.",
        errors: proposedValidation.errors,
      });
    }

    const currentActions = new Set(currentMatrix.actions);
    const proposedActions = new Set(proposedMatrix.actions);

    const addedActions = proposedMatrix.actions.filter((a) => !currentActions.has(a));
    const removedActions = currentMatrix.actions.filter((a) => !proposedActions.has(a));
    const modifiedActions = proposedMatrix.actions.filter((a) => currentActions.has(a));

    const affectedRoles = new Set<string>();
    const revokedActionsByRole: Record<string, string[]> = {};
    const grantedActionsByRole: Record<string, string[]> = {};

    for (const role of proposedMatrix.roles) {
      const currentGrants = new Set(currentMatrix.grants[role] ?? []);
      const proposedGrants = new Set(proposedMatrix.grants[role] ?? []);
      const revoked = Array.from(currentGrants).filter((a) => !proposedGrants.has(a));
      const granted = Array.from(proposedGrants).filter((a) => !currentGrants.has(a));
      if (revoked.length) {
        revokedActionsByRole[role] = revoked;
        affectedRoles.add(role);
      }
      if (granted.length) {
        grantedActionsByRole[role] = granted;
        affectedRoles.add(role);
      }
    }

    for (const role of currentMatrix.roles) {
      if (!proposedMatrix.roles.includes(role)) {
        const revoked = currentMatrix.grants[role] ?? [];
        if (revoked.length) {
          revokedActionsByRole[role] = [...revoked];
          affectedRoles.add(role);
        }
      }
    }

    const breakingChange =
      removedActions.length > 0 ||
      Object.keys(revokedActionsByRole).length > 0 ||
      currentMatrix.roles.some((role) => !proposedMatrix.roles.includes(role));

    const requiresAdminConfirmation = breakingChange;

    const snapshotDigest = this.digestPermissionMatrix(currentMatrix);
    const proposedDigest = this.digestPermissionMatrix(proposedMatrix);
    const previewToken = createHash("sha256")
      .update(`${snapshotDigest}:${proposedDigest}:${actor.id}`)
      .digest("hex");

    const rollbackPlan = {
      snapshotDigest,
      proposedDigest,
      steps: [
        "Restore the permission matrix from the recorded snapshot digest.",
        "Re-run previewPermissionDiff to confirm the restored matrix matches the snapshot.",
        "Invalidate any pending preview tokens issued against the proposed matrix.",
      ],
    };

    return {
      addedActions,
      removedActions,
      modifiedActions,
      affectedRoles: Array.from(affectedRoles),
      revokedActionsByRole,
      grantedActionsByRole,
      breakingChange,
      requiresAdminConfirmation,
      previewToken,
      rollbackPlan,
      generatedAt: new Date().toISOString(),
      generatedBy: actor.id,
    };
  }

  /**
   * Retry-safe retrieval of the current permission matrix. The first call
   * records a snapshot; subsequent calls return the same snapshot until it is
   * explicitly replaced.
   */
  getCurrentPermissionMatrix(snapshotKey = "default"): PermissionMatrix | undefined {
    return this.permissionMatrixSnapshots.get(snapshotKey);
  }

  setCurrentPermissionMatrix(
    matrix: PermissionMatrix,
    snapshotKey = "default",
  ): PermissionMatrix {
    const validation = this.validatePermissionMatrix(matrix, "current");
    if (!validation.valid) {
      throw new BadRequestException({
        message: "Invalid permission matrix.",
        errors: validation.errors,
      });
    }
    this.permissionMatrixSnapshots.set(snapshotKey, matrix);
    return matrix;
  }

  validatePermissionMatrix(
    matrix: PermissionMatrix,
    label = "matrix",
  ): PermissionMatrixValidationResult {
    const errors: string[] = [];
    if (!matrix || typeof matrix !== "object") {
      return { valid: false, errors: [`${label} must be an object.`] };
    }
    for (const key of PERMISSION_DIFF_REQUIRED_ARRAYS) {
      if (!Array.isArray((matrix as any)[key])) {
        errors.push(`${label}.${key} must be an array.`);
      }
    }
    if (Array.isArray(matrix.actions)) {
      if (matrix.actions.length === 0) {
        errors.push(`${label}.actions must not be empty.`);
      }
      const seen = new Set<string>();
      for (const action of matrix.actions) {
        if (typeof action !== "string" || !action.trim()) {
          errors.push(`${label}.actions contains an invalid action.`);
          continue;
        }
        if (seen.has(action)) {
          errors.push(`${label}.actions contains duplicate action "${action}".`);
        }
        seen.add(action);
      }
    }
    if (Array.isArray(matrix.roles)) {
      const seenRoles = new Set<string>();
      for (const role of matrix.roles) {
        if (typeof role !== "string" || !role.trim()) {
          errors.push(`${label}.roles contains an invalid role.`);
          continue;
        }
        if (seenRoles.has(role)) {
          errors.push(`${label}.roles contains duplicate role "${role}".`);
        }
        seenRoles.add(role);
      }
    }
    if (matrix.grants && typeof matrix.grants === "object") {
      for (const [role, actions] of Object.entries(matrix.grants)) {
        if (!Array.isArray(actions)) {
          errors.push(`${label}.grants.${role} must be an array.`);
        }
      }
    }
    return { valid: errors.length === 0, errors };
  }

  private digestPermissionMatrix(matrix: PermissionMatrix): string {
    const canonical = {
      actions: [...matrix.actions].sort(),
      roles: [...matrix.roles].sort(),
      grants: Object.keys(matrix.grants ?? {})
        .sort()
        .reduce<Record<string, string[]>>((acc, role) => {
          acc[role] = [...(matrix.grants[role] ?? [])].sort();
          return acc;
        }, {}),
    };
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  }

  private normalizeTransferTtl(expiresInSeconds?: number): number {
    if (
      typeof expiresInSeconds === "number" &&
      Number.isFinite(expiresInSeconds) &&
      expiresInSeconds > 0
    ) {
      return Math.min(Math.floor(expiresInSeconds), MAX_TRANSFER_TTL_SECONDS);
    }
    return DEFAULT_TRANSFER_TTL_SECONDS;
  }

  private isTransferExpired(record: OwnershipTransferRecord, now: Date): boolean {
    return new Date(record.expiresAt).getTime() <= now.getTime();
  }

  private requireTransfer(transferId: string): OwnershipTransferRecord {
    const record = this.ownershipTransfers.get(transferId);
    if (!record) {
      throw new NotFoundException(`Ownership transfer ${transferId} was not found.`);
    }
    return record;
  }

  private transitionTransfer(
    record: OwnershipTransferRecord,
    status: OwnershipTransferStatus,
    now: Date,
    actorId?: string,
  ): void {
    record.status = status;
    record.updatedAt = now.toISOString();
    const auditType: OwnershipTransferAuditEvent["type"] =
      status === OwnershipTransferStatus.ACCEPTED
        ? "TRANSFER_ACCEPTED"
        : status === OwnershipTransferStatus.REJECTED
          ? "TRANSFER_REJECTED"
          : status === OwnershipTransferStatus.CANCELLED
            ? "TRANSFER_CANCELLED"
            : "TRANSFER_EXPIRED";
    this.recordTransferAudit({
      type: auditType,
      transferId: record.id,
      resourceId: record.resourceId,
      actorId,
      at: record.updatedAt,
    });
  }

  private denyTransferAccess(
    record: OwnershipTransferRecord,
    actor: OwnershipTransferActor | undefined,
    now: Date,
    action: string,
  ): never {
    this.recordTransferAudit({
      type: "TRANSFER_ACCESS_DENIED",
      transferId: record.id,
      resourceId: record.resourceId,
      actorId: actor?.id,
      at: now.toISOString(),
      detail: `Actor is not authorized to ${action} this transfer.`,
    });
    throw new ForbiddenException(
      `Actor is not authorized to ${action} ownership transfer ${record.id}.`,
    );
  }

  private recordTransferAudit(event: OwnershipTransferAuditEvent): void {
    this.ownershipTransferAuditLog.push(event);
  }

  private readList(key: string): string[] {
    const value = this.configService?.get<string>(key, "") ?? "";
    return value
      .split(",")
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean);
  }

  private reject(
    code: PolicyViolationCode,
    field: "asset" | "amount" | "side",
    message: string,
    details: { limit?: number; allowedValues?: string[] } = {},
  ): PolicyDecision {
    return { allowed: false, violation: { code, field, message, ...details } };
  }
}
