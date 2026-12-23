import {
  ArgumentMetadata,
  BadRequestException,
  Injectable,
  PipeTransform,
} from "@nestjs/common";
import {
  InputLimitOptions,
  validatePayloadLimits,
} from "../validation/input-limits.validator";

export type InputLimitOptionsResolver = (
  metadata?: ArgumentMetadata,
) => InputLimitOptions | undefined;

/**
 * Global or route-scoped PipeTransform enforcing strict payload size,
 * JSON nesting depth, and property cardinality limits.
 *
 * Runs before class-transformer to prevent memory exhaustion and Hash-DoS.
 */
@Injectable()
export class InputLimitsPipe implements PipeTransform {
  private readonly resolveOptions?: InputLimitOptionsResolver;

  constructor(
    private readonly defaultOptions?: InputLimitOptions,
    resolveOptions?: InputLimitOptionsResolver,
  ) {
    this.resolveOptions = resolveOptions;
  }

  transform(value: unknown, metadata?: ArgumentMetadata): unknown {
    // Only inspect body and custom payloads; skip param/query (handled by guard).
    if (metadata?.type && metadata.type !== "body" && metadata.type !== "custom") {
      return value;
    }

    if (value === null || value === undefined) {
      return value;
    }

    const options = this.resolveOptions?.(metadata) ?? this.defaultOptions;
    const result = validatePayloadLimits(value, options);

    if (!result.valid) {
      const violations = result.violations ?? [];
      const primary = violations[0];
      const summary = violations.map((v) => `${v.fieldPath}: ${v.message}`);

      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        message: "Input size or cardinality limit exceeded",
        code: primary?.code ?? "PAYLOAD_LIMIT_EXCEEDED",
        violations,
        summary,
        remediation:
          "Reduce batch cardinality, prune nested JSON depth, or chunk your request into smaller payloads.",
      });
    }

    return value;
  }
}