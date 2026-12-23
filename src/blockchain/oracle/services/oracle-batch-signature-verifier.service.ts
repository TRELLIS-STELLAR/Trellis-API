import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  getAddress,
  keccak256,
  toUtf8Bytes,
  TypedDataDomain,
  TypedDataField,
  verifyTypedData,
} from "ethers";
import { canonicalizePayload } from "src/blockchain/oracle/submission-verifier.service";

export type BatchItemRejectionCode =
  | "MALFORMED"
  | "UNAUTHORIZED_CALLER"
  | "UNAUTHORIZED_SIGNER"
  | "EXPIRED"
  | "SIGNATURE_INVALID"
  | "PAYLOAD_HASH_MISMATCH"
  | "NONCE_BELOW_WINDOW"
  | "NONCE_ABOVE_WINDOW"
  | "NONCE_REPLAYED"
  | "DUPLICATE_IN_BATCH"
  | "BATCH_LIMIT_EXCEEDED"
  | "TRANSIENT_STORE_ERROR";

export interface OracleBatchPayloadItem {
  itemId: string;
  signer: string;
  payloadType: string;
  payloadHash?: string;
  nonce: string | number | bigint;
  expiresAt: number;
  data: Record<string, unknown>;
  signature: string;
}

export interface BatchVerificationActor {
  actorId: string;
  scopes: string[];
}

export interface BatchVerificationOptions {
  batchId?: string;
  /** When true, any invalid item rolls back all nonce reservations in the batch. */
  atomic?: boolean;
  /** Required caller scope. Defaults to `oracle:batch:verify`. */
  requiredScope?: string;
  /** Override current timestamp in unix seconds (useful for deterministic tests). */
  nowSeconds?: number;
}

export interface BatchItemVerificationResult {
  itemId: string;
  signer: string;
  nonce: string;
  status: "accepted" | "rejected";
  code?: BatchItemRejectionCode;
  retryable?: boolean;
  message?: string;
  recoveredSigner?: string;
}

export interface BatchVerificationResult {
  batchId: string;
  atomic: boolean;
  status: "verified" | "partial" | "rejected";
  rolledBack: boolean;
  total: number;
  acceptedCount: number;
  rejectedCount: number;
  attempts: number;
  results: BatchItemVerificationResult[];
}

export interface SignerNonceWindowState {
  signer: string;
  /** Lowest nonce currently accepted in the sliding window (inclusive). */
  floorNonce: bigint;
  /** Nonces >= floorNonce that have already been consumed. */
  consumedNonces: Set<bigint>;
  version: number;
}

export interface ReplayNonceWindowStore {
  getWindow(signer: string): Promise<SignerNonceWindowState>;
  saveWindow(
    signer: string,
    expectedVersion: number,
    next: SignerNonceWindowState,
  ): Promise<boolean>;
  restoreWindow(
    signer: string,
    snapshot: SignerNonceWindowState,
  ): Promise<void>;
}

export class TransientNonceStoreError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "TransientNonceStoreError";
  }
}

export class OracleBatchAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OracleBatchAuthorizationError";
  }
}

/**
 * In-memory reference store for per-signer sliding replay nonce windows.
 */
export class InMemoryReplayNonceWindowStore implements ReplayNonceWindowStore {
  private readonly windows = new Map<string, SignerNonceWindowState>();

  async getWindow(signer: string): Promise<SignerNonceWindowState> {
    const key = signer.toLowerCase();
    const existing = this.windows.get(key);
    if (!existing) {
      return {
        signer: key,
        floorNonce: 0n,
        consumedNonces: new Set<bigint>(),
        version: 0,
      };
    }
    return cloneWindowState(existing);
  }

  async saveWindow(
    signer: string,
    expectedVersion: number,
    next: SignerNonceWindowState,
  ): Promise<boolean> {
    const key = signer.toLowerCase();
    const currentVersion = this.windows.get(key)?.version ?? 0;
    if (currentVersion !== expectedVersion) {
      return false;
    }
    this.windows.set(key, cloneWindowState(next));
    return true;
  }

  async restoreWindow(
    signer: string,
    snapshot: SignerNonceWindowState,
  ): Promise<void> {
    this.windows.set(signer.toLowerCase(), cloneWindowState(snapshot));
  }
}

export type BatchSignatureVerifyFn = (
  item: OracleBatchPayloadItem,
  canonicalPayloadHash: string,
  domain: TypedDataDomain,
  types: Record<string, TypedDataField[]>,
) => Promise<string | null> | string | null;

export interface OracleBatchVerifierConfig {
  /** Sliding window width above floorNonce (default: 64). */
  nonceWindowSize?: number;
  /** Maximum number of items allowed in a single batch (default: 100). */
  maxBatchSize?: number;
  /** Maximum retry attempts on transient store/contention errors (default: 3). */
  maxRetries?: number;
  /** Base retry backoff in ms (default: 10). */
  retryDelayMs?: number;
  /** Maximum allowed future expiry horizon in seconds (default: 3600). */
  maxExpiryHorizonSeconds?: number;
  /** Initial authorized signer addresses (case-insensitive). */
  authorizedSigners?: string[];
  /** Custom EIP-712 domain override. */
  domain?: TypedDataDomain;
  /** Custom signature verification function (defaults to ethers verifyTypedData). */
  verifySignatureFn?: BatchSignatureVerifyFn;
  /** Custom nonce window store (defaults to InMemoryReplayNonceWindowStore). */
  store?: ReplayNonceWindowStore;
  /** Clock provider returning current unix seconds. */
  nowSeconds?: () => number;
}

const ORACLE_PAYLOAD_TYPES: Record<string, TypedDataField[]> = {
  OraclePayload: [
    { name: "payloadType", type: "string" },
    { name: "payloadHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
    { name: "data", type: "string" },
  ],
};

function cloneWindowState(
  state: SignerNonceWindowState,
): SignerNonceWindowState {
  return {
    signer: state.signer,
    floorNonce: state.floorNonce,
    consumedNonces: new Set<bigint>(state.consumedNonces),
    version: state.version,
  };
}

function parseNonce(raw: string | number | bigint): bigint | null {
  try {
    if (typeof raw === "bigint") {
      return raw >= 0n ? raw : null;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw < 0) return null;
      return BigInt(raw);
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      return BigInt(trimmed);
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeAddress(address: string): string | null {
  try {
    return getAddress(address).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Verifies batches of signed oracle payloads with a per-signer sliding replay
 * nonce window, signer & caller authorization, retry on transient store errors,
 * and atomic rollback support.
 */
@Injectable()
export class OracleBatchSignatureVerifierService {
  private readonly logger = new Logger(
    OracleBatchSignatureVerifierService.name,
  );
  private readonly nonceWindowSize: bigint;
  private readonly maxBatchSize: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly maxExpiryHorizonSeconds: number;
  private readonly authorizedSigners = new Set<string>();
  private readonly domain: TypedDataDomain;
  private readonly store: ReplayNonceWindowStore;
  private readonly verifySignatureFn: BatchSignatureVerifyFn;
  private readonly nowSecondsFn: () => number;
  private readonly batchSnapshots = new Map<
    string,
    Map<string, SignerNonceWindowState>
  >();

  constructor(
    configService?: ConfigService,
    options: OracleBatchVerifierConfig = {},
  ) {
    this.nonceWindowSize = BigInt(options.nonceWindowSize ?? 64);
    this.maxBatchSize = options.maxBatchSize ?? 100;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 10;
    this.maxExpiryHorizonSeconds = options.maxExpiryHorizonSeconds ?? 3600;
    this.store = options.store ?? new InMemoryReplayNonceWindowStore();
    this.nowSecondsFn =
      options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

    const chainId = Number(configService?.get<string>("CHAIN_ID", "1") ?? "1");
    const verifyingContract =
      configService?.get<string>(
        "ORACLE_CONTRACT_ADDRESS",
        "0x0000000000000000000000000000000000000000",
      ) ?? "0x0000000000000000000000000000000000000000";

    this.domain = options.domain ?? {
      name: "Trellis Oracle",
      version: "1",
      chainId: Number.isFinite(chainId) ? chainId : 1,
      verifyingContract,
    };

    this.verifySignatureFn =
      options.verifySignatureFn ?? this.defaultVerifyTypedData.bind(this);

    const configuredSigners =
      options.authorizedSigners ??
      (configService?.get<string>("ORACLE_AUTHORIZED_SIGNERS", "") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    for (const signer of configuredSigners) {
      this.authorizeSigner(signer);
    }
  }

  authorizeSigner(address: string): void {
    const normalized = normalizeAddress(address);
    if (!normalized) {
      throw new Error(`Invalid signer address: ${address}`);
    }
    this.authorizedSigners.add(normalized);
  }

  revokeSigner(address: string): boolean {
    const normalized = normalizeAddress(address);
    if (!normalized) return false;
    return this.authorizedSigners.delete(normalized);
  }

  isAuthorizedSigner(address: string): boolean {
    const normalized = normalizeAddress(address);
    return normalized !== null && this.authorizedSigners.has(normalized);
  }

  computePayloadHash(data: Record<string, unknown>): string {
    return keccak256(toUtf8Bytes(canonicalizePayload(data)));
  }

  getDomain(): TypedDataDomain {
    return { ...this.domain };
  }

  /**
   * Verify a batch of signed oracle payloads.
   *
   * Security ordering per item:
   * 1. Caller authorization (fail fast before any cryptographic or store work)
   * 2. Structural & nonce parsing validation
   * 3. Signer allowlist check
   * 4. Expiry & horizon bounds check
   * 5. Payload hash & EIP-712 signature verification
   * 6. Sliding replay nonce window check & atomic commit
   */
  async verifyBatch(
    items: OracleBatchPayloadItem[],
    actor: BatchVerificationActor,
    options: BatchVerificationOptions = {},
  ): Promise<BatchVerificationResult> {
    const requiredScope = options.requiredScope ?? "oracle:batch:verify";
    if (!actor || !actor.scopes.includes(requiredScope)) {
      throw new OracleBatchAuthorizationError(
        `Actor '${actor?.actorId ?? "unknown"}' lacks required scope '${requiredScope}'`,
      );
    }

    const batchId =
      options.batchId ??
      `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const atomic = options.atomic ?? false;
    const nowSec = options.nowSeconds ?? this.nowSecondsFn();

    if (!Array.isArray(items) || items.length === 0) {
      return {
        batchId,
        atomic,
        status: "rejected",
        rolledBack: false,
        total: 0,
        acceptedCount: 0,
        rejectedCount: 0,
        attempts: 1,
        results: [],
      };
    }

    if (items.length > this.maxBatchSize) {
      return {
        batchId,
        atomic,
        status: "rejected",
        rolledBack: false,
        total: items.length,
        acceptedCount: 0,
        rejectedCount: items.length,
        attempts: 1,
        results: items.map((item) => ({
          itemId: item.itemId,
          signer: item.signer,
          nonce: String(item.nonce),
          status: "rejected",
          code: "BATCH_LIMIT_EXCEEDED",
          retryable: false,
          message: `Batch size ${items.length} exceeds maximum allowed ${this.maxBatchSize}`,
        })),
      };
    }

    // Phase 1: Cryptographic & structural verification (no store mutations)
    const preChecked: Array<{
      item: OracleBatchPayloadItem;
      normalizedSigner?: string;
      parsedNonce?: bigint;
      recoveredSigner?: string;
      rejection?: BatchItemVerificationResult;
    }> = [];

    const seenInBatch = new Set<string>();

    for (const item of items) {
      const pre = await this.preVerifyItem(item, nowSec, seenInBatch);
      preChecked.push(pre);
    }

    if (atomic && preChecked.some((p) => p.rejection)) {
      const results = preChecked.map(
        (p) =>
          p.rejection ?? {
            itemId: p.item.itemId,
            signer: p.normalizedSigner ?? p.item.signer,
            nonce: String(p.item.nonce),
            status: "rejected" as const,
            code: "MALFORMED" as const,
            retryable: false,
            message: "Atomic batch aborted due to another invalid item",
          },
      );
      return {
        batchId,
        atomic,
        status: "rejected",
        rolledBack: true,
        total: items.length,
        acceptedCount: 0,
        rejectedCount: items.length,
        attempts: 1,
        results,
      };
    }

    // Phase 2: Replay nonce window evaluation & commit with bounded retries
    let attempt = 0;
    while (attempt <= this.maxRetries) {
      attempt++;
      const preBatchSnapshots = new Map<string, SignerNonceWindowState>();
      const workingWindows = new Map<string, SignerNonceWindowState>();
      const results: BatchItemVerificationResult[] = [];
      let transientFailure = false;

      try {
        for (const entry of preChecked) {
          if (entry.rejection) {
            results.push(entry.rejection);
            continue;
          }

          const signer = entry.normalizedSigner!;
          const nonce = entry.parsedNonce!;

          let windowState = workingWindows.get(signer);
          if (!windowState) {
            const loaded = await this.store.getWindow(signer);
            preBatchSnapshots.set(signer, cloneWindowState(loaded));
            windowState = cloneWindowState(loaded);
            workingWindows.set(signer, windowState);
          }

          const windowCheck = this.evaluateAndReserveNonce(windowState, nonce);
          if (!windowCheck.ok) {
            results.push({
              itemId: entry.item.itemId,
              signer,
              nonce: nonce.toString(),
              status: "rejected",
              code: windowCheck.code,
              retryable: false,
              message: windowCheck.message,
              recoveredSigner: entry.recoveredSigner,
            });
          } else {
            results.push({
              itemId: entry.item.itemId,
              signer,
              nonce: nonce.toString(),
              status: "accepted",
              recoveredSigner: entry.recoveredSigner,
            });
          }
        }

        const anyRejected = results.some((r) => r.status === "rejected");
        if (atomic && anyRejected) {
          return {
            batchId,
            atomic,
            status: "rejected",
            rolledBack: true,
            total: items.length,
            acceptedCount: 0,
            rejectedCount: items.length,
            attempts: attempt,
            results: results.map((r) =>
              r.status === "accepted"
                ? {
                    ...r,
                    status: "rejected",
                    code: "NONCE_REPLAYED",
                    retryable: false,
                    message: "Atomic batch rolled back due to nonce rejection",
                  }
                : r,
            ),
          };
        }

        // Persist updated windows only for signers that had at least one accepted item
        const acceptedSigners = new Set(
          results.filter((r) => r.status === "accepted").map((r) => r.signer),
        );
        const committedSigners: string[] = [];

        for (const signer of acceptedSigners) {
          const snapshot = preBatchSnapshots.get(signer)!;
          const nextState = workingWindows.get(signer)!;
          nextState.version = snapshot.version + 1;

          const saved = await this.store.saveWindow(
            signer,
            snapshot.version,
            nextState,
          );
          if (!saved) {
            // Rollback any signers already committed in this attempt
            for (const committed of committedSigners) {
              await this.store.restoreWindow(
                committed,
                preBatchSnapshots.get(committed)!,
              );
            }
            transientFailure = true;
            break;
          }
          committedSigners.push(signer);
        }

        if (transientFailure) {
          if (attempt <= this.maxRetries) {
            await this.sleep(this.retryDelayMs * attempt);
            continue;
          }
          return {
            batchId,
            atomic,
            status: "rejected",
            rolledBack: true,
            total: items.length,
            acceptedCount: 0,
            rejectedCount: items.length,
            attempts: attempt,
            results: items.map((item) => ({
              itemId: item.itemId,
              signer: item.signer,
              nonce: String(item.nonce),
              status: "rejected",
              code: "TRANSIENT_STORE_ERROR",
              retryable: true,
              message:
                "Nonce window optimistic concurrency contention exceeded retries",
            })),
          };
        }

        if (acceptedSigners.size > 0) {
          const savedSnapshots = new Map<string, SignerNonceWindowState>();
          for (const signer of acceptedSigners) {
            savedSnapshots.set(signer, preBatchSnapshots.get(signer)!);
          }
          this.batchSnapshots.set(batchId, savedSnapshots);
        }

        const acceptedCount = results.filter(
          (r) => r.status === "accepted",
        ).length;
        const rejectedCount = results.length - acceptedCount;
        const status =
          rejectedCount === 0
            ? "verified"
            : acceptedCount === 0
              ? "rejected"
              : "partial";

        return {
          batchId,
          atomic,
          status,
          rolledBack: false,
          total: items.length,
          acceptedCount,
          rejectedCount,
          attempts: attempt,
          results,
        };
      } catch (error) {
        // Restore any partial snapshots on transient error
        for (const [signer, snapshot] of preBatchSnapshots.entries()) {
          try {
            await this.store.restoreWindow(signer, snapshot);
          } catch {
            this.logger.error(
              `Failed to restore nonce window snapshot for ${signer}`,
            );
          }
        }

        const isTransient =
          error instanceof TransientNonceStoreError ||
          (error as { retryable?: boolean })?.retryable === true;

        if (isTransient && attempt <= this.maxRetries) {
          await this.sleep(this.retryDelayMs * attempt);
          continue;
        }

        return {
          batchId,
          atomic,
          status: "rejected",
          rolledBack: true,
          total: items.length,
          acceptedCount: 0,
          rejectedCount: items.length,
          attempts: attempt,
          results: items.map((item) => ({
            itemId: item.itemId,
            signer: item.signer,
            nonce: String(item.nonce),
            status: "rejected",
            code: "TRANSIENT_STORE_ERROR",
            retryable: isTransient,
            message:
              error instanceof Error
                ? error.message
                : "Nonce store operation failed",
          })),
        };
      }
    }

    /* istanbul ignore next */
    return {
      batchId,
      atomic,
      status: "rejected",
      rolledBack: true,
      total: items.length,
      acceptedCount: 0,
      rejectedCount: items.length,
      attempts: attempt,
      results: [],
    };
  }

  /**
   * Explicitly rolls back a previously committed batch's nonce reservations
   * (e.g., if downstream on-chain submission fails before broadcast).
   */
  async rollbackBatch(
    batchId: string,
    actor: BatchVerificationActor,
    requiredScope = "oracle:batch:verify",
  ): Promise<boolean> {
    if (!actor || !actor.scopes.includes(requiredScope)) {
      throw new OracleBatchAuthorizationError(
        `Actor '${actor?.actorId ?? "unknown"}' lacks required scope '${requiredScope}'`,
      );
    }

    const snapshots = this.batchSnapshots.get(batchId);
    if (!snapshots) {
      return false;
    }

    for (const [signer, snapshot] of snapshots.entries()) {
      await this.store.restoreWindow(signer, snapshot);
    }
    this.batchSnapshots.delete(batchId);
    return true;
  }

  async getSignerWindow(signer: string): Promise<SignerNonceWindowState> {
    const normalized = normalizeAddress(signer);
    if (!normalized) {
      throw new Error(`Invalid signer address: ${signer}`);
    }
    return this.store.getWindow(normalized);
  }

  private async preVerifyItem(
    item: OracleBatchPayloadItem,
    nowSec: number,
    seenInBatch: Set<string>,
  ): Promise<{
    item: OracleBatchPayloadItem;
    normalizedSigner?: string;
    parsedNonce?: bigint;
    recoveredSigner?: string;
    rejection?: BatchItemVerificationResult;
  }> {
    if (
      !item ||
      typeof item.itemId !== "string" ||
      !item.itemId.trim() ||
      typeof item.payloadType !== "string" ||
      !item.payloadType.trim() ||
      typeof item.signature !== "string" ||
      !item.signature.trim() ||
      !item.data ||
      typeof item.data !== "object"
    ) {
      return {
        item,
        rejection: {
          itemId: item?.itemId ?? "unknown",
          signer: item?.signer ?? "unknown",
          nonce: String(item?.nonce ?? ""),
          status: "rejected",
          code: "MALFORMED",
          retryable: false,
          message: "Missing or malformed oracle payload fields",
        },
      };
    }

    const normalizedSigner = normalizeAddress(item.signer);
    if (!normalizedSigner) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: item.signer,
          nonce: String(item.nonce),
          status: "rejected",
          code: "MALFORMED",
          retryable: false,
          message: "Invalid signer address format",
        },
      };
    }

    const parsedNonce = parseNonce(item.nonce);
    if (parsedNonce === null) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: String(item.nonce),
          status: "rejected",
          code: "MALFORMED",
          retryable: false,
          message: "Nonce must be a non-negative integer",
        },
      };
    }

    const batchKey = `${normalizedSigner}:${parsedNonce.toString()}`;
    if (seenInBatch.has(batchKey)) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "DUPLICATE_IN_BATCH",
          retryable: false,
          message: "Duplicate (signer, nonce) pair within the same batch",
        },
      };
    }
    seenInBatch.add(batchKey);

    if (!this.authorizedSigners.has(normalizedSigner)) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "UNAUTHORIZED_SIGNER",
          retryable: false,
          message: `Signer ${normalizedSigner} is not in the authorized oracle signer set`,
        },
      };
    }

    if (
      !Number.isFinite(item.expiresAt) ||
      item.expiresAt <= nowSec ||
      item.expiresAt - nowSec > this.maxExpiryHorizonSeconds
    ) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "EXPIRED",
          retryable: false,
          message:
            item.expiresAt <= nowSec
              ? "Oracle payload signature has expired"
              : `Oracle payload expiry exceeds max horizon of ${this.maxExpiryHorizonSeconds}s`,
        },
      };
    }

    let computedHash: string;
    try {
      computedHash = this.computePayloadHash(item.data);
    } catch (error) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "MALFORMED",
          retryable: false,
          message:
            error instanceof Error
              ? error.message
              : "Payload canonicalization failed",
        },
      };
    }

    if (
      item.payloadHash &&
      item.payloadHash.toLowerCase() !== computedHash.toLowerCase()
    ) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "PAYLOAD_HASH_MISMATCH",
          retryable: false,
          message: "Provided payloadHash does not match canonical payload hash",
        },
      };
    }

    let recovered: string | null = null;
    try {
      recovered = await this.verifySignatureFn(
        item,
        computedHash,
        this.domain,
        ORACLE_PAYLOAD_TYPES,
      );
    } catch {
      recovered = null;
    }

    const normalizedRecovered = recovered ? normalizeAddress(recovered) : null;
    if (!normalizedRecovered || normalizedRecovered !== normalizedSigner) {
      return {
        item,
        rejection: {
          itemId: item.itemId,
          signer: normalizedSigner,
          nonce: parsedNonce.toString(),
          status: "rejected",
          code: "SIGNATURE_INVALID",
          retryable: false,
          message: "EIP-712 signature does not match claimed signer",
          recoveredSigner: normalizedRecovered ?? undefined,
        },
      };
    }

    return {
      item,
      normalizedSigner,
      parsedNonce,
      recoveredSigner: normalizedRecovered,
    };
  }

  private evaluateAndReserveNonce(
    windowState: SignerNonceWindowState,
    nonce: bigint,
  ): { ok: boolean; code?: BatchItemRejectionCode; message?: string } {
    if (nonce < windowState.floorNonce) {
      return {
        ok: false,
        code: "NONCE_BELOW_WINDOW",
        message: `Nonce ${nonce} is below sliding window floor ${windowState.floorNonce}`,
      };
    }

    const ceilingNonce = windowState.floorNonce + this.nonceWindowSize - 1n;
    if (nonce > ceilingNonce) {
      return {
        ok: false,
        code: "NONCE_ABOVE_WINDOW",
        message: `Nonce ${nonce} exceeds sliding window ceiling ${ceilingNonce}`,
      };
    }

    if (windowState.consumedNonces.has(nonce)) {
      return {
        ok: false,
        code: "NONCE_REPLAYED",
        message: `Nonce ${nonce} was already consumed within the replay window`,
      };
    }

    windowState.consumedNonces.add(nonce);

    // Compact sliding window: advance floorNonce past contiguous consumed nonces
    while (windowState.consumedNonces.has(windowState.floorNonce)) {
      windowState.consumedNonces.delete(windowState.floorNonce);
      windowState.floorNonce += 1n;
    }

    return { ok: true };
  }

  private defaultVerifyTypedData(
    item: OracleBatchPayloadItem,
    canonicalPayloadHash: string,
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
  ): string | null {
    const value = {
      payloadType: item.payloadType.trim().toLowerCase(),
      payloadHash: canonicalPayloadHash,
      nonce: parseNonce(item.nonce)!.toString(),
      expiresAt: Math.floor(item.expiresAt).toString(),
      data: canonicalizePayload(item.data),
    };
    return verifyTypedData(domain, types, value, item.signature);
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
