import {
  CriticalJourneySpec,
  ProbeHttpResponse,
  SyntheticProbeError,
} from "./synthetic-monitor.types";

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function assertStatus(
  res: ProbeHttpResponse,
  expected: number[],
  code: string,
  remediation: string,
): void {
  if (expected.includes(res.status)) {
    return;
  }
  const retryable = RETRYABLE_HTTP_STATUSES.has(res.status);
  const allowed = expected.join("/");
  throw new SyntheticProbeError(
    `Expected HTTP ${allowed} but received ${res.status}`,
    code,
    retryable,
    remediation,
    res.status,
  );
}

/**
 * Builds the canonical critical API journeys for synthetic monitoring (#621):
 * 1. Health & readiness probe
 * 2. Authentication & unauthorized rejection check
 * 3. Core authenticated read/query flow
 * 4. Payment preflight boundary guard (non-mutating)
 */
export function createCriticalJourneys(): CriticalJourneySpec[] {
  const healthReadiness: CriticalJourneySpec = {
    id: "health-readiness",
    name: "Health and Readiness Probes",
    description: "Verifies liveness and dependency readiness endpoints.",
    sloBudget: {
      maxJourneyLatencyMs: 650,
      maxConsecutiveFailures: 3,
      circuitCooldownMs: 60_000,
    },
    steps: [
      {
        id: "liveness-probe",
        name: "GET /health liveness",
        sloLatencyMs: 250,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/health",
          });
          assertStatus(
            res,
            [200],
            "HEALTH_LIVENESS_FAILED",
            "Check API process health and ingress routing.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
      {
        id: "readiness-probe",
        name: "GET /health/ready dependency readiness",
        sloLatencyMs: 400,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/health/ready",
          });
          assertStatus(
            res,
            [200],
            "HEALTH_READINESS_FAILED",
            "Inspect database, Redis, and upstream Stellar readiness checks.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
    ],
  };

  const authAccessControl: CriticalJourneySpec = {
    id: "auth-access-control",
    name: "Authentication and Access Control",
    description: "Verifies unauthenticated rejection and valid session access.",
    sloBudget: {
      maxJourneyLatencyMs: 1_200,
      maxConsecutiveFailures: 3,
      circuitCooldownMs: 60_000,
    },
    steps: [
      {
        id: "reject-unauthenticated",
        name: "Reject missing bearer token",
        sloLatencyMs: 300,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/api/v1/portfolios",
          });
          if (res.status >= 200 && res.status < 300) {
            throw new SyntheticProbeError(
              "Protected endpoint accepted unauthenticated request",
              "AUTH_BYPASS_DETECTED",
              false,
              "Verify global auth guard registration immediately.",
              res.status,
            );
          }
          assertStatus(
            res,
            [401, 403],
            "AUTH_UNEXPECTED_STATUS",
            "Inspect auth guard responses for missing credentials.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
      {
        id: "reject-malformed-token",
        name: "Reject malformed bearer token",
        sloLatencyMs: 300,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/api/v1/portfolios",
            headers: { authorization: "Bearer malformed.invalid.token" },
          });
          if (res.status >= 200 && res.status < 300) {
            throw new SyntheticProbeError(
              "Protected endpoint accepted malformed bearer token",
              "AUTH_BYPASS_DETECTED",
              false,
              "Inspect JWT verification strategy and signing keys.",
              res.status,
            );
          }
          assertStatus(
            res,
            [401, 403],
            "AUTH_MALFORMED_TOKEN_STATUS",
            "Ensure malformed tokens return 401/403.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
      {
        id: "verify-authenticated-session",
        name: "Allow valid synthetic user token",
        sloLatencyMs: 400,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/api/v1/portfolios",
            headers: { authorization: `Bearer ${ctx.userToken}` },
          });
          assertStatus(
            res,
            [200],
            "AUTH_VALID_TOKEN_FAILED",
            "Rotate synthetic user token or inspect auth service health.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
      {
        id: "reject-insufficient-role",
        name: "Reject non-admin access to cache stats",
        sloLatencyMs: 300,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/cache/stats",
            headers: { authorization: `Bearer ${ctx.userToken}` },
          });
          if (res.status >= 200 && res.status < 300) {
            throw new SyntheticProbeError(
              "User token unexpectedly accessed privileged admin route",
              "PRIVILEGE_ESCALATION_DETECTED",
              false,
              "Verify METRICS_AUTH_TOKEN and admin role guards.",
              res.status,
            );
          }
          assertStatus(
            res,
            [401, 403],
            "AUTH_ROLE_CHECK_FAILED",
            "Inspect privileged endpoint authorization middleware.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
    ],
  };

  const corePortfolioRead: CriticalJourneySpec = {
    id: "core-portfolio-read",
    name: "Core Portfolio and Asset Query",
    description: "Exercises authenticated read queries within SLO latency.",
    sloBudget: {
      maxJourneyLatencyMs: 1_200,
      maxConsecutiveFailures: 3,
      circuitCooldownMs: 60_000,
    },
    steps: [
      {
        id: "list-portfolios",
        name: "List user portfolios",
        sloLatencyMs: 600,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/api/v1/portfolios?limit=10",
            headers: { authorization: `Bearer ${ctx.userToken}` },
          });
          assertStatus(
            res,
            [200],
            "PORTFOLIO_READ_FAILED",
            "Inspect portfolio service and database read replicas.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
      {
        id: "query-assets",
        name: "Query supported Stellar assets",
        sloLatencyMs: 600,
        retryable: true,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/api/v1/assets?limit=10",
            headers: { authorization: `Bearer ${ctx.userToken}` },
          });
          assertStatus(
            res,
            [200],
            "ASSET_QUERY_FAILED",
            "Inspect asset search cache and Horizon sync state.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
    ],
  };

  const paymentPreflight: CriticalJourneySpec = {
    id: "payment-preflight-guard",
    name: "Payment Idempotency Preflight Guard",
    description: "Verifies malformed idempotency keys fail without writes.",
    sloBudget: {
      maxJourneyLatencyMs: 500,
      maxConsecutiveFailures: 3,
      circuitCooldownMs: 60_000,
    },
    steps: [
      {
        id: "reject-malformed-idempotency-key",
        name: "Reject short Idempotency-Key header",
        sloLatencyMs: 400,
        retryable: false,
        execute: async (ctx) => {
          const res = await ctx.client.request({
            method: "POST",
            path: "/api/v1/payments",
            headers: {
              authorization: `Bearer ${ctx.userToken}`,
              "idempotency-key": "bad",
            },
            body: { amount: "1.0000000" },
          });
          if (res.status >= 200 && res.status < 300) {
            throw new SyntheticProbeError(
              "Payment endpoint accepted malformed Idempotency-Key",
              "VALIDATION_BYPASS_DETECTED",
              false,
              "Inspect IdempotencyInterceptor registration on payment routes.",
              res.status,
            );
          }
          assertStatus(
            res,
            [400],
            "PAYMENT_PREFLIGHT_FAILED",
            "Inspect payment input validation and idempotency interceptor.",
          );
          return { httpStatus: res.status, latencyMs: res.latencyMs };
        },
      },
    ],
  };

  return [
    healthReadiness,
    authAccessControl,
    corePortfolioRead,
    paymentPreflight,
  ];
}
