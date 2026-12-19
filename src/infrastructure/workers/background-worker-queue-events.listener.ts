import {
  InjectQueue,
  OnQueueEvent,
  QueueEventsHost,
  QueueEventsListener,
} from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Job, Queue } from "bullmq";
import { BackgroundWorkerService } from "./background-worker.service";

@QueueEventsListener("background-jobs")
export class BackgroundWorkerQueueEventsListener extends QueueEventsHost {
  private readonly logger = new Logger(
    BackgroundWorkerQueueEventsListener.name,
  );

  constructor(
    private readonly backgroundWorkerService: BackgroundWorkerService,
    @InjectQueue("background-jobs") private readonly queue: Queue,
  ) {
    super();
  }

  @OnQueueEvent("active")
  handleActive({ jobId }: { jobId: string }) {
    this.backgroundWorkerService.handleJobActive(jobId);
  }

  @OnQueueEvent("completed")
  handleCompleted({
    jobId,
    returnvalue,
  }: {
    jobId: string;
    returnvalue: string;
  }) {
    let result: unknown;
    try {
      result = JSON.parse(returnvalue) as unknown;
    } catch (error) {
      this.logger.error(
        `Could not decode result for completed job ${jobId}`,
        error instanceof Error ? error.stack : undefined,
      );
      result = returnvalue;
    }
    this.backgroundWorkerService.handleJobCompleted(jobId, result);
  }

  @OnQueueEvent("failed")
  async handleFailed({
    jobId,
    failedReason,
  }: {
    jobId: string;
    failedReason: string;
  }) {
    let job: Job | undefined;
    try {
      job = await this.queue.getJob(jobId);
    } catch (error) {
      this.logger.error(
        `Could not retrieve failed job ${jobId} metadata`,
        error instanceof Error ? error.stack : undefined,
      );
      this.backgroundWorkerService.handleJobFailed(jobId, failedReason);
      return;
    }
    this.backgroundWorkerService.handleJobFailed(
      jobId,
      failedReason,
      job?.attemptsMade,
      job?.opts.attempts,
    );
  }

  @OnQueueEvent("progress")
  handleProgress({ jobId, data }: { jobId: string; data: unknown }) {
    this.backgroundWorkerService.handleJobProgress(jobId, data);
  }
}
