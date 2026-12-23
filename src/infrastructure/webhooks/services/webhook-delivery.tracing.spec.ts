import { Logger } from "@nestjs/common";
import { ROOT_CONTEXT, context, propagation, trace } from "@opentelemetry/api";
import { HttpService } from "@nestjs/axios";
import { Job, Queue } from "bullmq";
import { of, throwError } from "rxjs";
import { Repository } from "typeorm";
import { WebhookDeliveryService } from "./webhook-delivery.service";
import { WebhookHmacService } from "./webhook-hmac.service";
import { WebhookEventService } from "./webhook-event.service";
import {
  WebhookDeliveryJobData,
  WebhookProcessor,
} from "./webhook-processor.service";
import { WebhookSubscriptionService } from "./webhook-subscription.service";
import {
  WebhookDelivery,
  WebhookDeliveryStatus,
} from "../entities/webhook-delivery.entity";
import { WebhookDeadLetter } from "../entities/webhook-dead-letter.entity";
import { WebhookEvent } from "../entities/webhook-event.entity";
import {
  WebhookSubscription,
  WebhookSubscriptionStatus,
} from "../entities/webhook-subscription.entity";
import {
  createInMemoryTraceHarness,
  ensureTraceInstrumentation,
} from "../../../observability/async-job-tracing";

const W3C_TRACEPARENT_REGEX =
  /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

describe("WebhookDeliveryService W3C Trace Context propagation (#164)", () => {
  let harness: ReturnType<typeof createInMemoryTraceHarness>;

  const subscription: Partial<WebhookSubscription> = {
    id: "sub-1",
    url: "https://hooks.example.com/trellis",
    signingKey: "whsec_test_secret",
    headers: { "X-Custom-Header": "custom-value" },
    maxRetries: 3,
    retryDelayMs: 1000,
    backoffMultiplier: 2,
    timeoutMs: 5000,
    userId: "user-1",
    status: WebhookSubscriptionStatus.ACTIVE,
  };

  const event: Partial<WebhookEvent> = {
    id: "evt-1",
    eventType: "payment.completed",
    aggregateId: "pay-1",
    payload: { amount: 42, currency: "USDC" },
  };

  let deliveries: Map<string, Partial<WebhookDelivery>>;
  let deadLetters: Partial<WebhookDeadLetter>[];
  let http: { post: jest.Mock };
  let hmacService: WebhookHmacService;
  let service: WebhookDeliveryService;

  beforeAll(() => {
    ensureTraceInstrumentation();
    harness = createInMemoryTraceHarness();
    trace.setGlobalTracerProvider(harness.provider);
  });

  beforeEach(() => {
    deliveries = new Map();
    deadLetters = [];
    let nextId = 0;

    const deliveryRepo = {
      create: jest.fn((value: Partial<WebhookDelivery>) => ({
        attempts: 0,
        ...value,
      })),
      save: jest.fn(async (value: Partial<WebhookDelivery>) => {
        value.id = value.id ?? `del-${++nextId}`;
        deliveries.set(value.id, { ...value });
        return value;
      }),
      findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
        deliveries.has(where.id) ? { ...deliveries.get(where.id) } : null,
      ),
    };

    const deadLetterRepo = {
      create: jest.fn((value: Partial<WebhookDeadLetter>) => ({ ...value })),
      save: jest.fn(async (value: Partial<WebhookDeadLetter>) => {
        value.id = value.id ?? `dl-${deadLetters.length + 1}`;
        deadLetters.push(value);
        return value;
      }),
      findOne: jest.fn(
        async ({ where }: { where: { id: string } }) =>
          deadLetters.find((d) => d.id === where.id) ?? null,
      ),
    };

    const updateChain = {
      update: () => updateChain,
      set: () => updateChain,
      where: () => updateChain,
      execute: async () => ({}),
    };

    const eventRepo = {
      findOne: jest.fn(async () => event),
      createQueryBuilder: () => updateChain,
    };

    const subscriptionRepo = {
      findOne: jest.fn(async () => subscription),
    };

    http = {
      post: jest.fn(() =>
        of({
          status: 200,
          data: "ok",
          headers: { "content-type": "text/plain" },
        }),
      ),
    };

    jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    hmacService = new WebhookHmacService();
    service = new WebhookDeliveryService(
      deliveryRepo as unknown as Repository<WebhookDelivery>,
      deadLetterRepo as unknown as Repository<WebhookDeadLetter>,
      eventRepo as unknown as Repository<WebhookEvent>,
      subscriptionRepo as unknown as Repository<WebhookSubscription>,
      http as unknown as HttpService,
      hmacService,
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await harness.provider.forceFlush();
    harness.exporter.reset();
  });

  const sentHeaders = (call = 0): Record<string, string> =>
    http.post.mock.calls[call][2].headers;

  const sentPayload = (call = 0): string => http.post.mock.calls[call][1];

  it("injects a valid W3C traceparent header and persists matching traceId on WebhookDelivery", async () => {
    const [delivery] = await service.createDeliveries(event as WebhookEvent, [
      subscription as WebhookSubscription,
    ]);

    const tracer = harness.provider.getTracer("test.webhook");
    let activeTraceId = "";
    let activeSpanId = "";

    const completed = await tracer.startActiveSpan(
      "webhook.dispatch",
      async (span) => {
        try {
          activeTraceId = span.spanContext().traceId;
          activeSpanId = span.spanContext().spanId;
          return await service.processDelivery(delivery.id);
        } finally {
          span.end();
        }
      },
    );

    expect(completed.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(http.post).toHaveBeenCalledTimes(1);

    const headers = sentHeaders();
    expect(headers.traceparent).toBeDefined();

    const match = W3C_TRACEPARENT_REGEX.exec(headers.traceparent);
    expect(match).not.toBeNull();

    const [, traceId, spanId, traceFlags] = match!;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceId).not.toBe("00000000000000000000000000000000");
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spanId).not.toBe("0000000000000000");
    expect(["00", "01"]).toContain(traceFlags);

    expect(traceId).toBe(activeTraceId);
    expect(spanId).toBe(activeSpanId);

    // Persisted delivery record must store the exact same traceId.
    expect(completed.traceId).toBe(traceId);
    const stored = deliveries.get(delivery.id);
    expect(stored?.traceId).toBe(traceId);
    expect(stored?.requestHeaders?.traceparent).toBe(headers.traceparent);

    // Existing HMAC signature, custom headers, and payload remain intact.
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Webhook-Event-Id"]).toBe(event.id);
    expect(headers["X-Webhook-Event-Type"]).toBe(event.eventType);
    expect(headers["X-Custom-Header"]).toBe("custom-value");
    expect(
      hmacService.verify(
        sentPayload(),
        subscription.signingKey!,
        headers["X-Webhook-Signature"],
      ),
    ).toBe(true);
    expect(JSON.parse(sentPayload())).toMatchObject({
      id: event.id,
      type: event.eventType,
      aggregateId: event.aggregateId,
      data: event.payload,
      attempt: 1,
    });
  });

  it("propagates tracestate when present on the active span context", async () => {
    const [delivery] = await service.createDeliveries(event as WebhookEvent, [
      subscription as WebhookSubscription,
    ]);

    const upstreamTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const upstreamParentSpanId = "00f067aa0ba902b7";
    const upstreamTraceState = "trellis=1,vendor=abc123";

    const parentCtx = propagation.extract(ROOT_CONTEXT, {
      traceparent: `00-${upstreamTraceId}-${upstreamParentSpanId}-01`,
      tracestate: upstreamTraceState,
    });

    const tracer = harness.provider.getTracer("test.webhook");
    const completed = await tracer.startActiveSpan(
      "webhook.dispatch",
      {},
      parentCtx,
      async (span) => {
        try {
          return await service.processDelivery(delivery.id);
        } finally {
          span.end();
        }
      },
    );

    const headers = sentHeaders();
    const match = W3C_TRACEPARENT_REGEX.exec(headers.traceparent);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(upstreamTraceId);
    expect(match![3]).toBe("01");
    expect(headers.tracestate).toBe(upstreamTraceState);
    expect(completed.traceId).toBe(upstreamTraceId);
    expect(deliveries.get(delivery.id)?.traceId).toBe(upstreamTraceId);
  });

  it("omits tracestate when none is attached to the active span", async () => {
    const [delivery] = await service.createDeliveries(event as WebhookEvent, [
      subscription as WebhookSubscription,
    ]);

    const tracer = harness.provider.getTracer("test.webhook");
    await tracer.startActiveSpan("webhook.dispatch", async (span) => {
      try {
        await service.processDelivery(delivery.id);
      } finally {
        span.end();
      }
    });

    const headers = sentHeaders();
    expect(headers.traceparent).toMatch(W3C_TRACEPARENT_REGEX);
    expect(headers.tracestate).toBeUndefined();
  });

  it("delivers webhooks gracefully when no active span context is available", async () => {
    const [delivery] = await service.createDeliveries(event as WebhookEvent, [
      subscription as WebhookSubscription,
    ]);

    const completed = await context.with(ROOT_CONTEXT, () =>
      service.processDelivery(delivery.id),
    );

    expect(completed.status).toBe(WebhookDeliveryStatus.SUCCESS);
    expect(http.post).toHaveBeenCalledTimes(1);

    const headers = sentHeaders();
    expect(headers.traceparent).toBeUndefined();
    expect(headers.tracestate).toBeUndefined();
    expect(completed.traceId).toBeUndefined();
    expect(deliveries.get(delivery.id)?.traceId).toBeUndefined();
    expect(headers["X-Webhook-Signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("persists traceId even when the outgoing HTTP delivery fails", async () => {
    http.post.mockImplementation(() =>
      throwError(() => new Error("connect ECONNREFUSED")),
    );

    const [delivery] = await service.createDeliveries(event as WebhookEvent, [
      subscription as WebhookSubscription,
    ]);

    const tracer = harness.provider.getTracer("test.webhook");
    let activeTraceId = "";

    const failed = await tracer.startActiveSpan(
      "webhook.dispatch.fail",
      async (span) => {
        try {
          activeTraceId = span.spanContext().traceId;
          return await service.processDelivery(delivery.id);
        } finally {
          span.end();
        }
      },
    );

    expect(failed.status).toBe(WebhookDeliveryStatus.FAILED);
    expect(failed.traceId).toBe(activeTraceId);
    expect(deliveries.get(delivery.id)?.traceId).toBe(activeTraceId);
    expect(sentHeaders().traceparent).toContain(`00-${activeTraceId}-`);
  });

  it("propagates trace context across WebhookEventService enqueue and WebhookProcessor execution", async () => {
    const enqueuedJobs: Array<{ name: string; data: WebhookDeliveryJobData }> =
      [];

    const eventRepo = {
      create: jest.fn((v: Partial<WebhookEvent>) => ({ ...v })),
      save: jest.fn(async (v: Partial<WebhookEvent>) => ({
        id: event.id,
        ...v,
      })),
    };
    const subscriptionService = {
      findActiveForEvent: jest.fn(async () => [subscription]),
    };
    const queue = {
      add: jest.fn(async (name: string, data: WebhookDeliveryJobData) => {
        enqueuedJobs.push({ name, data });
      }),
    };

    const eventService = new WebhookEventService(
      eventRepo as unknown as Repository<WebhookEvent>,
      subscriptionService as unknown as WebhookSubscriptionService,
      service,
      queue as unknown as Queue,
    );
    const processor = new WebhookProcessor(service);

    const upstreamTraceId = "0af7651916cd43dd8448eb211c80319c";
    const upstreamParentSpanId = "b7ad6b7169203331";
    const upstreamTraceState = "trellis=prod";
    const parentCtx = propagation.extract(ROOT_CONTEXT, {
      traceparent: `00-${upstreamTraceId}-${upstreamParentSpanId}-01`,
      tracestate: upstreamTraceState,
    });

    // Producer side: publish event inside an active request span.
    const tracer = harness.provider.getTracer("test.http");
    await tracer.startActiveSpan(
      "POST /webhooks/events",
      {},
      parentCtx,
      async (span) => {
        try {
          await eventService.publishEvent({
            eventType: event.eventType!,
            payload: event.payload!,
            aggregateId: event.aggregateId,
          });
        } finally {
          span.end();
        }
      },
    );

    expect(enqueuedJobs).toHaveLength(1);

    // Consumer side: process job outside the HTTP request context.
    await context.with(ROOT_CONTEXT, () =>
      processor.handleDelivery({
        id: "job-1",
        name: "deliver",
        data: enqueuedJobs[0].data,
      } as unknown as Job<WebhookDeliveryJobData>),
    );

    const headers = sentHeaders();
    const match = W3C_TRACEPARENT_REGEX.exec(headers.traceparent);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(upstreamTraceId);
    expect(match![2]).not.toBe(upstreamParentSpanId);
    expect(headers.tracestate).toBe(upstreamTraceState);

    const deliveryId = enqueuedJobs[0].data.deliveryId;
    expect(deliveries.get(deliveryId)?.traceId).toBe(upstreamTraceId);
  });
});
