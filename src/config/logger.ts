import { LoggerService, StructuredLogEntry } from "../logging/logger.service";
import { createCloudWatchTransport } from "../logging/cloudwatch.transport";
import { createElkTransport } from "../logging/elk.transport";
import { LogLevel } from "../logging/winston.config";

type LogMethod =
  | "fatal"
  | "error"
  | "warn"
  | "info"
  | "debug"
  | "verbose"
  | "trace";

export function sanitizeLogValue(value: unknown, key?: string): unknown {
  const sensitiveKey =
    /(password|passwd|token|secret|private.?key|access.?token|authorization|bearer|credit.?card|cookie|api.?key)/i;
  const email = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
  const phone = /(?<!\w)(?:\+?\d[\d\s().-]{7,}\d)(?!\w)/g;

  const sanitize = (current: unknown, key?: string): unknown => {
    if (key && sensitiveKey.test(key)) return "[REDACTED]";
    if (typeof current === "string") {
      return current.replace(email, "[REDACTED]").replace(phone, "[REDACTED]");
    }
    if (Array.isArray(current)) return current.map((item) => sanitize(item));
    if (current && typeof current === "object") {
      return Object.fromEntries(
        Object.entries(current as Record<string, unknown>).map(
          ([name, item]) => [name, sanitize(item, name)],
        ),
      );
    }
    return current;
  };

  return sanitize(value, key);
}

export const nestLogger = new LoggerService({
  level: (process.env.LOG_LEVEL as LogLevel | undefined) ?? "info",
});

createCloudWatchTransport(nestLogger.winstonLogger);
createElkTransport(nestLogger.winstonLogger);

export function createLogger(context: Record<string, unknown> = {}) {
  const write = (
    level: LogMethod,
    value: unknown,
    messageOrMetadata?: unknown,
  ): void => {
    const first =
      value && typeof value === "object"
        ? (sanitizeLogValue(value) as Record<string, unknown>)
        : {};
    const second =
      messageOrMetadata && typeof messageOrMetadata === "object"
        ? (sanitizeLogValue(messageOrMetadata) as Record<string, unknown>)
        : {};
    const message =
      typeof messageOrMetadata === "string"
        ? messageOrMetadata
        : typeof value === "string"
          ? value
          : typeof first.message === "string"
            ? first.message
            : "Application log";
    const entry: StructuredLogEntry = {
      ...context,
      ...first,
      ...second,
      message,
    };

    switch (level) {
      case "fatal":
        nestLogger.fatal(entry);
        break;
      case "error":
        nestLogger.error(entry);
        break;
      case "warn":
        nestLogger.warn(entry);
        break;
      case "info":
        nestLogger.info(entry);
        break;
      case "debug":
        nestLogger.debug(entry);
        break;
      case "verbose":
        nestLogger.verbose(entry);
        break;
      case "trace":
        nestLogger.trace(entry);
        break;
    }
  };

  return {
    fatal: (value: unknown, messageOrMetadata?: unknown) =>
      write("fatal", value, messageOrMetadata),
    error: (value: unknown, messageOrMetadata?: unknown) =>
      write("error", value, messageOrMetadata),
    warn: (value: unknown, messageOrMetadata?: unknown) =>
      write("warn", value, messageOrMetadata),
    info: (value: unknown, messageOrMetadata?: unknown) =>
      write("info", value, messageOrMetadata),
    debug: (value: unknown, messageOrMetadata?: unknown) =>
      write("debug", value, messageOrMetadata),
    trace: (value: unknown, messageOrMetadata?: unknown) =>
      write("trace", value, messageOrMetadata),
    child: (childContext: Record<string, unknown>) =>
      createLogger({ ...context, ...childContext }),
  };
}

export const logger = createLogger();
