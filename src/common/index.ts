// Errors
export { ErrorCode } from "./errors/error-codes";
export {
  AppException,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  RateLimitException,
} from "./errors/app.exception";
export type { ErrorResponse } from "./errors/app.exception";
export {
  PROBLEM_DETAILS_REGISTRY,
  getProblemDetails,
  toProblemDetails,
  isProblemDetailsErrorCode,
} from "./errors/problem-details.registry";
export type {
  ProblemDetailsDefinition,
  ProblemDetailsDocument,
} from "./errors/problem-details.registry";

// Guards
export { RolesGuard } from "./guard/roles.guard";
export { KycGuard } from "./guard/kyc.guard";
export { ThrottlerUserIpGuard } from "./guard/throttler.guard";
export { QuotaGuard } from "./guard/quota.guard";
export { NonceGuard } from "./guard/nonce.guard";

// RBAC
export { Roles, RequireRole, ROLES_KEY } from "./guard/roles.decorator";
export * from "./guard/roles.enum";

// Decorators
export { IS_PUBLIC_KEY, Public } from "./decorators/public.decorator";
export { SKIP_KYC_KEY, SkipKyc } from "./decorators/skip-kyc.decorator";
export { RateLimit } from "./decorators/rate-limit.decorator";

// Cache
export {
  CacheModule,
  CacheService,
  CacheStatsService,
  CacheWarmingService,
  CacheInvalidationService,
  CacheTag,
  Cacheable,
  CacheInvalidate,
  CacheKeyGenerator,
} from "./cache";
export type {
  CacheConfig,
  CacheableOptions,
  CacheInvalidateOptions,
} from "./cache";

// Middleware
export { LoggingMiddleware } from "./middleware/logging.middleware";
export type {
  LoggingMiddlewareConfig,
  RouteLogConfig,
  LogLevel,
} from "./middleware/logging.config";
export {
  SENSITIVE_HEADERS,
  SENSITIVE_BODY_FIELDS,
  REQUEST_ID_HEADER,
} from "./middleware/logging.config";

// Correlation
export { CorrelationModule } from "./correlation/correlation.module";
export { CorrelationIdMiddleware } from "./correlation/correlation-id.middleware";
export { CorrelationAuthInterceptor } from "./correlation/correlation-auth.interceptor";
export { CorrelationHttpInterceptor } from "./correlation/correlation-http.interceptor";
export {
  getCorrelationId,
  getCorrelationContext,
  runWithCorrelation,
  withCorrelationHeaders,
  withJobCorrelation,
  runJobWithCorrelation,
  normalizeCorrelationId,
  generateCorrelationId,
  deriveContractCorrelationId,
  resolveInboundCorrelationId,
  CORRELATION_ID_HEADER,
  REQUEST_ID_HEADER as CORRELATION_REQUEST_ID_HEADER,
  JOB_CORRELATION_FIELD,
  MAX_CORRELATION_ID_LENGTH,
} from "./correlation/correlation-context";
export type {
  CorrelationContext,
  CorrelationSource,
  ResolvedCorrelation,
} from "./correlation/correlation-context";
