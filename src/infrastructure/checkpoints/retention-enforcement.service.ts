import { Injectable, Logger } from '@nestjs/common';
import { CheckpointService } from './checkpoint.service';

/**
 * Retention enforcement service for checkpoint lifecycle management.
 * Issue #553 - Implements retention policies and deletion verification.
 */
@Injectable()
export class RetentionEnforcementService {
  private readonly logger = new Logger(RetentionEnforcementService.name);

  constructor(private readonly checkpointService: CheckpointService) {}

  /**
   * Enforce retention policy by cleaning up expired checkpoints.
   * Returns count of deleted checkpoints for verification.
   */
  async enforceRetention(): Promise<{ deleted: number; verified: boolean }> {
    try {
      const deleted = await this.checkpointService.cleanupExpiredCheckpoints();
      
      this.logger.log(`Retention enforcement: deleted ${deleted} expired checkpoints`);
      
      return {
        deleted,
        verified: true,
      };
    } catch (error) {
      this.logger.error('Retention enforcement failed', error);
      return {
        deleted: 0,
        verified: false,
      };
    }
  }

  /**
   * Verify deletion of checkpoints by checking they no longer exist.
   */
  async verifyDeletion(operationIds: string[]): Promise<boolean> {
    const checkpoints = this.checkpointService.listCheckpoints({});
    const existingIds = new Set(checkpoints.map((cp) => cp.operationId));
    
    const allDeleted = operationIds.every((id) => !existingIds.has(id));
    
    if (allDeleted) {
      this.logger.log(`Verified deletion of ${operationIds.length} checkpoints`);
    } else {
      this.logger.warn(`Some checkpoints still exist after deletion attempt`);
    }
    
    return allDeleted;
  }
}
