import { Logger } from "@nestjs/common";
import { Queue } from "bullmq";
import { BackgroundWorkerService } from "./background-worker.service";
import { BackgroundWorkerQueueEventsListener } from "./background-worker-queue-events.listener";

describe("BackgroundWorkerQueueEventsListener", () => {
  let queue: { getJob: jest.Mock };
  let workerService: {
    handleJobActive: jest.Mock;
    handleJobCompleted: jest.Mock;
    handleJobFailed: jest.Mock;
    handleJobProgress: jest.Mock;
  };
  let listener: BackgroundWorkerQueueEventsListener;

  beforeEach(() => {
    queue = { getJob: jest.fn() };
    workerService = {
      handleJobActive: jest.fn(),
      handleJobCompleted: jest.fn(),
      handleJobFailed: jest.fn(),
      handleJobProgress: jest.fn(),
    };
    listener = new BackgroundWorkerQueueEventsListener(
      workerService as unknown as BackgroundWorkerService,
      queue as unknown as Queue,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it("maps queue events to background worker state handlers", async () => {
    queue.getJob.mockResolvedValue({
      attemptsMade: 2,
      opts: { attempts: 5 },
    });

    listener.handleActive({ jobId: "job-1" });
    listener.handleCompleted({
      jobId: "job-1",
      returnvalue: '{"result":"ok"}',
    });
    await listener.handleFailed({
      jobId: "job-1",
      failedReason: "temporary failure",
    });
    listener.handleProgress({ jobId: "job-1", data: 50 });

    expect(workerService.handleJobActive).toHaveBeenCalledWith("job-1");
    expect(workerService.handleJobCompleted).toHaveBeenCalledWith("job-1", {
      result: "ok",
    });
    expect(workerService.handleJobFailed).toHaveBeenCalledWith(
      "job-1",
      "temporary failure",
      2,
      5,
    );
    expect(workerService.handleJobProgress).toHaveBeenCalledWith("job-1", 50);
  });

  it("logs invalid completed result payloads and preserves the raw result", () => {
    const logError = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
    listener.handleCompleted({
      jobId: "job-2",
      returnvalue: "invalid-json",
    });

    expect(logError).toHaveBeenCalled();
    expect(workerService.handleJobCompleted).toHaveBeenCalledWith(
      "job-2",
      "invalid-json",
    );
  });
});
