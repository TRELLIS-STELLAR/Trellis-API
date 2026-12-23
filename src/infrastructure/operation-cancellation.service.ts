import { Injectable, Logger } from '@nestjs/common';

/**
 * Operation cancellation and cleanup service.
 * Issue #546 - Handles cancellation and cleanup for long operations.
 */
@Injectable()
export class OperationCancellationService {
  private readonly logger = new Logger(OperationCancellationService.name);
  private readonly runningOperations = new Map<string, { cancel: () => void; cleanup: () => Promise<void> }>();

  /**
   * Register a long-running operation with cancellation support.
   */
  registerOperation(
    operationId: string,
    cancelFn: () => void,
    cleanupFn: () => Promise<void>
  ): void {
    this.runningOperations.set(operationId, { cancel: cancelFn, cleanup: cleanupFn });
    this.logger.log(`Registered operation: ${operationId}`);
  }

  /**
   * Cancel a running operation.
   */
  async cancelOperation(operationId: string): Promise<boolean> {
    const operation = this.runningOperations.get(operationId);
    
    if (!operation) {
      this.logger.warn(`Operation not found: ${operationId}`);
      return false;
    }

    operation.cancel();
    await operation.cleanup();
    this.runningOperations.delete(operationId);
    
    this.logger.log(`Cancelled operation: ${operationId}`);
    return true;
  }

  /**
   * Cleanup all running operations.
   */
  async cleanupAll(): Promise<number> {
    let count = 0;
    
    for (const [operationId, operation] of this.runningOperations.entries()) {
      await operation.cleanup();
      this.runningOperations.delete(operationId);
      count++;
    }
    
    this.logger.log(`Cleaned up ${count} operations`);
    return count;
  }
}
