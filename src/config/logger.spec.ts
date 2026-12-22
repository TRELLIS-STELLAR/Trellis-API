import { createLogger, logger, nestLogger } from "./logger";

describe("Winston-backed application logger", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("preserves structured messages and redacts sensitive metadata", () => {
    const info = jest.spyOn(nestLogger, "info").mockImplementation(() => {});

    logger.info(
      { password: "private-value", email: "person@example.com" },
      "Authentication event",
    );

    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Authentication event",
        password: "[REDACTED]",
        email: "[REDACTED]",
      }),
    );
  });

  it("preserves child logger context", () => {
    const warn = jest.spyOn(nestLogger, "warn").mockImplementation(() => {});

    createLogger({ component: "worker" }).warn("Job retried");

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Job retried",
        component: "worker",
      }),
    );
  });
});
