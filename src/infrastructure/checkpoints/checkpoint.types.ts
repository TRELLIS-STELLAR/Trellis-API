export enum CheckpointStatus {
  PENDING = "pending",
  IN_PROGRESS = "in_progress",
  COMPLETED = "completed",
  FAILED = "failed",
  ROLLED_BACK = "rolled_back",
}

export enum OperationType {
  HTTP_REQUEST = "http_request",
  DATABASE_WRITE = "database_write",
  EXTERNAL_API = "external_api",
  FILE_WRITE = "file_write",
  MESSAGE_PUBLISH = "message_publish",
  WEBHOOK_DELIVERY = "webhook_delivery",
  EMAIL_SEND = "email_send",
  PAYMENT_PROCESS = "payment_process",
}

export interface CheckpointMetadata {
  operationId: string;
  operationType: OperationType;
  idempotencyKey: string;
  parentOperationId?: string;
  correlationId?: string;
  actorId?: string;
  retryCount: number;
  maxRetries: number;
  createdAt: Date;
  updatedAt: Date;
  status: CheckpointStatus;
  context: Record<string, any>;
  request?: any;
  response?: any;
  error?: string;
  completedAt?: Date;
  rolledBackAt?: Date;
  rolledBackBy?: string;
  expiresAt?: Date;
  leaseExpiresAt?: Date;
}

export interface CheckpointGuard {
  operationId: string;
  canProceed: boolean;
  previousResult?: any;
  reason?: string;
}

export interface CheckpointStats {
  totalCheckpoints: number;
  pendingCheckpoints: number;
  completedCheckpoints: number;
  failedCheckpoints: number;
  rolledBackCheckpoints: number;
  duplicatesPrevented: number;
  avgCompletionTimeMs: number;
}

export class CheckpointPersistenceError extends Error {
  constructor(operationId: string, cause: unknown) {
    super(
      `Failed to persist checkpoint '${operationId}': ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "CheckpointPersistenceError";
  }
}

export interface CreateCheckpointOptions {
  parentOperationId?: string;
  correlationId?: string;
  maxRetries?: number;
  ttlMs?: number;
  request?: any;
  actorId?: string;
  leaseMs?: number;
}
