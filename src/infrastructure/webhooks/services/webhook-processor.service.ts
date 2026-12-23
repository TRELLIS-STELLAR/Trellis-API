import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Job } from "bullmq";
import { WebhookDeliveryService } from "./webhook-delivery.service";
import { runJobWithCorrelation } from "../../../common/correlation/correlation-context";
import { sanitizeErrorMessage } from "../../../logging/sanitize.util";
import {
  CapturedTraceContext,
  TRACE_CONTEXT_FIELD,
  runTracedJob,
} from "../../../observability/async-job-tracing";

export interface WebhookDeliveryJobData {
  deliveryId: string;
  eventId: string;
  /** Correlation ID of the request that raised the event (#270). */
  _correlationId?: string;
  /** W3C trace context captured when the webhook event was enqueued (#164). */
  [TRACE_CONTEXT_FIELD]?: CapturedTraceContext;
}

@Processor("webhook-delivery")
export class WebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhookProcessor.name);

  constructor(private readonly deliveryService: WebhookDeliveryService) {
    super();
  }

  async process(job: Job<WebhookDeliveryJobData>) {
    if (job.name !== "deliver") {
      throw new Error(`Unsupported webhook job: ${job.name}`);
    }
    return this.handleDelivery(job);
  }

  async handleDelivery(job: Job<WebhookDeliveryJobData>) {
    return runJobWithCorrelation(job.data, (correlationId) =>
      runTracedJob(
        "webhook.deliver",
        job.data as unknown as Record<string, unknown>,
        () => this.deliver(job, correlationId),
      ),
    );
  }

  private async deliver(
    job: Job<WebhookDeliveryJobData>,
    correlationId: string,
  ) {
    const { deliveryId } = job.data;
    this.logger.log(
      `Processing webhook delivery job ${job.id} for delivery ${deliveryId} [correlationId=${correlationId}]`,
    );

    try {
      const delivery = await this.deliveryService.processDelivery(deliveryId);
      return {
        status: delivery.status,
        deliveryId: delivery.id,
        attempts: delivery.attempts,
        statusCode: delivery.statusCode,
        durationMs: delivery.durationMs,
      };
    } catch (err: any) {
      this.logger.error(
        `Webhook delivery job ${job.id} failed [correlationId=${correlationId}]: ${sanitizeErrorMessage(String(err?.message ?? err))}`,
      );
      throw err;
    }
  }
}
