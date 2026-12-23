import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Job } from "bullmq";
import { EmailQueueService, EmailJobData } from "./email-queue.service";
import { TraceAsyncJob } from "src/observability/async-job-tracing";

@Processor("email")
export class EmailProcessor extends WorkerHost {
  private readonly logger = new Logger(EmailProcessor.name);
  constructor(private readonly queueService: EmailQueueService) {
    super();
  }

  @TraceAsyncJob("email.send")
  async process(job: Job<EmailJobData>) {
    if (job.name !== "send-email") {
      throw new Error(`Unsupported email job: ${job.name}`);
    }
    return this.handleSendEmail(job);
  }

  async handleSendEmail(job: Job<EmailJobData>) {
    this.logger.log(`Processing email job ${job.id}`);
    return this.queueService.processEmail(job);
  }
}
