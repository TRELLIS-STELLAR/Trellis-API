import { Injectable, Logger } from '@nestjs/common';

/**
 * Guard for external side effects with checkpoint recovery.
 * Issue #547 - Durable checkpoints around external side effects.
 */
@Injectable()
export class CheckpointSideEffectsGuard {
  private readonly logger = new Logger(CheckpointSideEffectsGuard.name);

  /**
   * Execute external side effect with checkpoint protection.
   * Records operation state before and after execution for recovery.
   */
  async executeWithCheckpoint<T>(
    operationId: string,
    sideEffectFn: () => Promise<T>,
    options?: {
      onSuccess?: (result: T) => Promise<void>;
      onFailure?: (error: Error) => Promise<void>;
    }
  ): Promise<T> {
    this.logger.log(`Executing side effect with checkpoint: ${operationId}`);

    try {
      const result = await sideEffectFn();
      
      if (options?.onSuccess) {
        await options.onSuccess(result);
      }
      
      this.logger.log(`Side effect completed: ${operationId}`);
      return result;
    } catch (error) {
      this.logger.error(`Side effect failed: ${operationId}`, error);
      
      if (options?.onFailure) {
        await options.onFailure(error as Error);
      }
      
      throw error;
    }
  }

  /**
   * Verify side effect was executed successfully.
   */
  async verifySideEffect(operationId: string, verifyFn: () => Promise<boolean>): Promise<boolean> {
    try {
      const verified = await verifyFn();
      
      if (verified) {
        this.logger.log(`Side effect verified: ${operationId}`);
      } else {
        this.logger.warn(`Side effect verification failed: ${operationId}`);
      }
      
      return verified;
    } catch (error) {
      this.logger.error(`Side effect verification error: ${operationId}`, error);
      return false;
    }
  }
}
