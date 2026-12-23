import { Injectable, Logger } from '@nestjs/common';

/**
 * Notification and webhook deduplication service.
 * Issue #552 - Prevents duplicate notification and webhook deliveries.
 */
@Injectable()
export class NotificationWebhookDeduplicationService {
  private readonly logger = new Logger(NotificationWebhookDeduplicationService.name);
  private readonly deliveryCache = new Map<string, { timestamp: number; result: any }>();
  private readonly TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  /**
   * Check if a notification/webhook has already been delivered.
   * Returns cached result if duplicate, otherwise proceeds.
   */
  async deduplicate(
    type: 'notification' | 'webhook',
    key: string,
    deliveryFn: () => Promise<any>
  ): Promise<{ delivered: boolean; result: any; wasDuplicate: boolean }> {
    const cached = this.deliveryCache.get(key);
    
    if (cached && Date.now() - cached.timestamp < this.TTL_MS) {
      this.logger.log(`${type} deduplicated: ${key}`);
      return {
        delivered: true,
        result: cached.result,
        wasDuplicate: true,
      };
    }

    try {
      const result = await deliveryFn();
      
      this.deliveryCache.set(key, {
        timestamp: Date.now(),
        result,
      });
      
      this.logger.log(`${type} delivered: ${key}`);
      
      return {
        delivered: true,
        result,
        wasDuplicate: false,
      };
    } catch (error) {
      this.logger.error(`${type} delivery failed: ${key}`, error);
      throw error;
    }
  }

  /**
   * Clear expired entries from deduplication cache.
   */
  async cleanup(): Promise<number> {
    const now = Date.now();
    let deleted = 0;
    
    for (const [key, entry] of this.deliveryCache.entries()) {
      if (now - entry.timestamp >= this.TTL_MS) {
        this.deliveryCache.delete(key);
        deleted++;
      }
    }
    
    this.logger.log(`Cleaned ${deleted} expired deduplication entries`);
    return deleted;
  }
}
