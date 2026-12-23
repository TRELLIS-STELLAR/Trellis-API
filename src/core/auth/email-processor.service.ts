import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Job } from "bullmq";
import { EmailService, EmailJobOptions } from "./email.service";

@Processor("auth-email")
export class AuthEmailProcessor extends WorkerHost {
  private readonly logger = new Logger(AuthEmailProcessor.name);

  constructor(private readonly emailService: EmailService) {
    super();
  }

  async process(job: Job<EmailJobOptions>) {
    if (job.name !== "send-email") {
      throw new Error(`Unsupported auth email job: ${job.name}`);
    }
    return this.handleSendEmail(job);
  }

  async handleSendEmail(job: Job<EmailJobOptions>) {
    this.logger.log(`Processing email job ${job.id} to ${job.data.to}`);
    return this.emailService.executeSendMail(job.data);
  }

  @OnWorkerEvent("failed")
  handleFailedJob(job: Job<EmailJobOptions> | undefined, error: Error) {
    if (!job) {
      this.logger.error(
        `Auth email worker failed: ${error.message}`,
        error.stack,
      );
      return;
    }
    const attempts = job.attemptsMade;
    const maxAttempts = job.opts.attempts || 4;

    if (attempts >= maxAttempts) {
      this.logger.error(
        `[DLQ] Email job ${job.id} to ${job.data.to} failed permanently after ${attempts} attempts. Subject: "${job.data.subject}". Error: ${error.message}`,
        error.stack,
      );
    } else {
      this.logger.warn(
        `Email job ${job.id} to ${job.data.to} failed attempt ${attempts}/${maxAttempts}. Will retry. Error: ${error.message}`,
      );
    }
  }
}
