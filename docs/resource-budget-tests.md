# Resource Budget Tests

## Overview

Resource budget tests validate that the system operates within defined limits under worst-case load conditions.

## Test Categories

### 1. Concurrent Request Limits
- Maximum: 1,000 concurrent requests
- Success rate: >95%
- Prevents thread pool exhaustion

### 2. Request Duration Budget
- Maximum: 5,000ms per request
- Prevents hung connections
- Ensures timeout handling

### 3. Memory Growth Budget
- Maximum: 100MB growth under load
- Prevents memory leaks
- Validates garbage collection

### 4. Retry Budget
- Maximum: 3 retry attempts
- Prevents retry storms
- Exponential backoff enforced

### 5. Response Size Budget
- Maximum: 1MB per response
- Prevents bandwidth exhaustion
- Early rejection of oversized payloads

## Running Tests

```bash
npm test -- test/load/worst-case-load.spec.ts
```

## Monitoring

Resource budgets should be monitored in production:
- Request latency percentiles (p95, p99)
- Memory usage trends
- Retry rates
- Response size distributions
