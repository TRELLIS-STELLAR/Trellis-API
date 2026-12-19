import { Controller, Get, INestApplication, Module } from "@nestjs/common";
import { APP_GUARD, Reflector } from "@nestjs/core";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { QuotaEnforcementGuard } from "../common/guard/quota-enforcement.guard";
import { QUOTA_BUDGET_REDIS } from "../common/quota/quota-budget.constants";
import { QuotaBudgetService } from "../common/quota/quota-budget.service";
import { RateLimit } from "../common/decorators/rate-limit.decorator";
import { DistributedRateLimitGuard } from "./rate-limiting.guard";
import { RateLimiterService } from "./rate-limiter.service";
import { RateLimitStrategy } from "./interfaces";

type ProbeRequest = Request & {
  tenant?: { id: string; tier?: string };
  user?: { id: string };
};

@Controller("limit-probe")
class RateLimitProbeController {
  @Get("ip")
  @RateLimit({
    level: "free",
    limit: 2,
    windowMs: 60_000,
    strategy: RateLimitStrategy.SlidingWindow,
  })
  ip() {
    return { ok: true };
  }

  @Get("user")
  @RateLimit({
    level: "free",
    limit: 2,
    windowMs: 60_000,
    strategy: RateLimitStrategy.SlidingWindow,
  })
  user() {
    return { ok: true };
  }

  @Get("tenant")
  @RateLimit({
    level: "free",
    limit: 20,
    windowMs: 60_000,
    strategy: RateLimitStrategy.SlidingWindow,
  })
  tenant() {
    return { ok: true };
  }
}

@Module({ controllers: [RateLimitProbeController] })
class RateLimitProbeModule {}

describe("consolidated rate-limit pipeline", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [RateLimitProbeModule],
      providers: [
        Reflector,
        {
          provide: RateLimiterService,
          useFactory: () =>
            new RateLimiterService(null, {
              keyPrefix: "rate-limit-e2e:",
              defaultStrategy: RateLimitStrategy.SlidingWindow,
            }),
        },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: QUOTA_BUDGET_REDIS, useValue: null },
        QuotaBudgetService,
        DistributedRateLimitGuard,
        QuotaEnforcementGuard,
        { provide: APP_GUARD, useClass: DistributedRateLimitGuard },
        { provide: APP_GUARD, useClass: QuotaEnforcementGuard },
      ],
    }).compile();

    moduleRef.get(QuotaBudgetService).registerTierLimit("free", 1);
    app = moduleRef.createNestApplication({ logger: false });
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const probeRequest = req as ProbeRequest;
      const userId = req.get("x-user-id");
      const tenantId = req.get("x-tenant-id");
      if (userId) {
        probeRequest.user = { id: userId };
      }
      if (tenantId) {
        probeRequest.tenant = {
          id: tenantId,
          tier: req.get("x-tenant-tier"),
        };
      }
      next();
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("enforces the configured per-IP limit over HTTP", async () => {
    const clientIp = "203.0.113.20";
    await request(app.getHttpServer())
      .get("/limit-probe/ip")
      .set("x-forwarded-for", clientIp)
      .expect(200);
    await request(app.getHttpServer())
      .get("/limit-probe/ip")
      .set("x-forwarded-for", clientIp)
      .expect(200);
    await request(app.getHttpServer())
      .get("/limit-probe/ip")
      .set("x-forwarded-for", clientIp)
      .expect(429);
  });

  it("enforces the configured per-user limit across different IPs", async () => {
    const userId = "user-limit-e2e";
    for (const clientIp of ["203.0.113.21", "203.0.113.22"]) {
      await request(app.getHttpServer())
        .get("/limit-probe/user")
        .set("x-user-id", userId)
        .set("x-forwarded-for", clientIp)
        .expect(200);
    }

    await request(app.getHttpServer())
      .get("/limit-probe/user")
      .set("x-user-id", userId)
      .set("x-forwarded-for", "203.0.113.23")
      .expect(429);
  });

  it("enforces monthly quotas for tenant identities over HTTP", async () => {
    const tenantId = "tenant-limit-e2e";
    await request(app.getHttpServer())
      .get("/limit-probe/tenant")
      .set("x-tenant-id", tenantId)
      .set("x-tenant-tier", "free")
      .expect(200);
    await request(app.getHttpServer())
      .get("/limit-probe/tenant")
      .set("x-tenant-id", tenantId)
      .set("x-tenant-tier", "free")
      .expect(429);
  });

  it("does not accept an untrusted tier header as the tenant plan", async () => {
    const tenantId = "tenant-untrusted-tier-e2e";
    await request(app.getHttpServer())
      .get("/limit-probe/tenant")
      .set("x-tenant-id", tenantId)
      .set("x-tier", "enterprise")
      .expect(200);
    await request(app.getHttpServer())
      .get("/limit-probe/tenant")
      .set("x-tenant-id", tenantId)
      .set("x-tier", "enterprise")
      .expect(429);
  });
});
