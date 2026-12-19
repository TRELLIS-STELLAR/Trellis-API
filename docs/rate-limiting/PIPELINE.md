# Rate-limit pipeline

The HTTP request pipeline has one implementation for each limit layer. The
global guard order is registered in `AppModule`:

1. `DistributedRateLimitGuard` applies the configured request-window policy.
   Every request consumes an IP bucket; authenticated requests also consume a
   user or wallet bucket. A request is rejected with `429` if either bucket is
   exhausted. Route-level `@RateLimit()` metadata may override the tier, limit,
   window, strategy, or bucket key.
2. `QuotaEnforcementGuard` enforces monthly plan quotas for requests with a
   tenant or API-key identity. It keys counters by tenant when available, then
   by API key, and returns `429` after the plan limit is exceeded. Monthly
   windows reset at 00:00 UTC on the first day of the next month.
3. The same quota guard applies resource-cost quotas only to routes annotated
   with `@EnforceQuota()`. These are separate from request counts and are
   intended for costly operations such as compute jobs or file uploads.

Tenant identities must be set by trusted authentication middleware on
`request.tenant.id`, `request.user.tenantId`, or
`request.user.tenant.id`. The monthly tier is resolved from the authenticated
tenant or user; client-supplied tier headers are not trusted, and `paid` is
treated as `pro`. API-key callers may provide the key through the authenticated
request or the `x-api-key` header.

`RateLimiterService` is the sole request-window implementation, and
`QuotaBudgetService` is the sole tenant/monthly and resource-budget
implementation. Both use Redis when configured and retain an in-memory
fallback for availability; deployments that require limits shared across
instances must configure Redis.

The Nest throttler guards, duplicate in-memory quota guard, express-rate-limit
dependency, secondary middleware limiter, and adaptive/expensive-operation
limiter implementations have been removed. Invitation endpoints use the
global request-window guard with explicit `@RateLimit()` policies instead of
registering another guard.

Run the end-to-end pipeline checks with:

```sh
npm test -- --runInBand src/rate-limiting/rate-limiting.e2e.spec.ts
```
