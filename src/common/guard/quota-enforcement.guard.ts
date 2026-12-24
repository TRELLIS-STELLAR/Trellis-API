/**
 * Enforces monthly tenant/API-key quotas globally and resource budgets on
 * routes annotated with @EnforceQuota().
 *
 * Hard mode (default): returns 429 with a remediation message when quota is exceeded.
 * Soft mode (@EnforceQuota({ ..., soft: true })): logs a warning and allows the request.
 *
 * Issue: #65
 */

import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  QUOTA_ENFORCE_KEY,
  QuotaEnforceOptions,
} from "../decorators/quota.decorator";
import { QuotaBudgetService } from "../quota/quota-budget.service";
import { normalizeMonthlyQuotaTier } from "../../config/quota.config";
import type { MonthlyQuotaTier } from "../../config/quota.config";

export type QuotaTier = MonthlyQuotaTier;

interface QuotaRequest {
  apiKey?: string;
  headers?: Record<string, unknown>;
  ip?: string;
  tenant?: { id?: string | number; tier?: string };
  user?: {
    address?: string;
    apiKey?: string;
    id?: string | number;
    plan?: { tier?: string };
    sub?: string | number;
    tenant?: { id?: string | number; tier?: string };
    tenantId?: string | number;
    tier?: string;
  };
}

interface QuotaResponse {
  header?: (name: string, value: string | number) => unknown;
  setHeader?: (name: string, value: string | number) => unknown;
}

@Injectable()
export class QuotaEnforcementGuard implements CanActivate {
  private readonly logger = new Logger(QuotaEnforcementGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly budget: QuotaBudgetService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options = this.reflector.getAllAndOverride<QuotaEnforceOptions>(
      QUOTA_ENFORCE_KEY,
      [context.getHandler(), context.getClass()],
    );

    const request = context.switchToHttp().getRequest<QuotaRequest>();
    const response = context.switchToHttp().getResponse<QuotaResponse>();
    if (options?.enforceMonthly !== false) {
      const monthlyActor = this.resolveMonthlyActor(request);
      if (monthlyActor) {
        await this.consumeMonthlyQuota(
          monthlyActor,
          request,
          response,
          options?.tier,
        );
      }
    }

    if (!options) return true;

    const actor = this.resolveActor(request);
    const cost = options.cost ?? 1;

    const result = await this.budget.consume(options.resource, actor, cost);

    // Always set informational headers
    this.setQuotaHeaders(
      response,
      result.limit,
      result.remaining,
      result.resetAt,
    );

    if (!result.allowed) {
      if (options.soft) {
        this.logger.warn(
          `[soft-quota] Actor ${actor} exceeded ${options.resource} quota ` +
            `(${result.total}/${result.limit}). Allowing request per soft-limit policy.`,
        );
        return true;
      }

      this.logger.warn(
        `[quota] Actor ${actor} blocked: ${options.resource} quota exhausted ` +
          `(${result.total}/${result.limit})`,
      );

      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Quota Exceeded",
          code: "QUOTA_EXCEEDED",
          message: result.message,
          resource: options.resource,
          limit: result.limit,
          used: result.total,
          remaining: 0,
          resetAt: result.resetAt.toISOString(),
          remediation:
            "Wait for your quota window to reset, or contact your administrator to request a limit increase.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private async consumeMonthlyQuota(
    monthlyActor: string,
    request: QuotaRequest,
    response: QuotaResponse,
    tierOverride?: QuotaTier,
  ): Promise<void> {
    const tier = tierOverride ?? this.resolveTier(request);
    const usage = await this.budget.incrementMonthlyUsage(monthlyActor, tier);
    this.setQuotaHeaders(response, usage.limit, usage.remaining, usage.resetAt);

    if (!usage.exceeded) return;

    this.logger.warn(
      `[quota] A ${tier} tenant exhausted monthly quota ` +
        `${usage.total}/${usage.limit}`,
    );
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: "Quota Exceeded",
        code: "QUOTA_EXCEEDED",
        message: `Monthly API call quota exceeded for ${tier} tier.`,
        tier,
        limit: usage.limit,
        used: usage.total,
        remaining: 0,
        resetAt: usage.resetAt.toISOString(),
        remediation:
          "Upgrade your subscription plan or wait for the monthly quota to reset.",
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private resolveActor(request: QuotaRequest): string {
    const tenantId = request.tenant?.id ?? request.user?.tenantId;
    if (tenantId !== undefined && tenantId !== null) {
      return `tenant:${String(tenantId)}`;
    }
    const user = request.user;
    if (user?.id) return `user:${user.id}`;
    if (user?.sub) return `user:${user.sub}`;
    if (user?.address) return `wallet:${String(user.address).toLowerCase()}`;
    const xff = request.headers?.["x-forwarded-for"];
    if (typeof xff === "string") return `ip:${xff.split(",")[0].trim()}`;
    return `ip:${request.ip ?? "unknown"}`;
  }

  private resolveMonthlyActor(request: QuotaRequest): string | null {
    const tenantId =
      request.tenant?.id ?? request.user?.tenantId ?? request.user?.tenant?.id;
    if (tenantId !== undefined && tenantId !== null) {
      return `tenant:${String(tenantId)}`;
    }

    const headers = request.headers ?? {};
    const raw = headers["x-api-key"] ?? request.apiKey ?? request.user?.apiKey;
    if (typeof raw === "string" && raw.length > 0) return raw;
    return null;
  }

  private resolveTier(request: QuotaRequest): QuotaTier {
    const candidate =
      request.user?.plan?.tier ??
      request.user?.tier ??
      request.tenant?.tier ??
      request.user?.tenant?.tier;
    return normalizeMonthlyQuotaTier(
      typeof candidate === "string" ? candidate : undefined,
    );
  }

  private setQuotaHeaders(
    response: QuotaResponse,
    limit: number,
    remaining: number,
    resetAt: Date,
  ): void {
    const safeLimit = isFinite(limit) ? limit : -1;
    const safeRemaining = isFinite(remaining) ? remaining : -1;
    const pairs: [string, string | number][] = [
      ["X-Quota-Limit", safeLimit],
      ["X-Quota-Remaining", safeRemaining],
      ["X-Quota-Reset", resetAt.toISOString()],
    ];
    for (const [name, value] of pairs) {
      if (typeof response?.setHeader === "function") {
        response.setHeader(name, value);
      } else if (typeof response?.header === "function") {
        response.header(name, value);
      } else {
        throw new TypeError("HTTP response does not support setting headers");
      }
    }
  }
}
