export interface RedactableContext {
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  attempt?: number;
  [key: string]: unknown;
}

const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'secret',
  'secretkey',
  'privatekey',
  'apikey',
  'api_key',
  'token',
  'email',
  'phone',
  'ssn',
  'ip',
  'ipaddress',
  'x-forwarded-for',
]);

const REDACTED = '[REDACTED]';

export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[TRUNCATED]';

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        out[key] = REDACTED;
      } else {
        out[key] = redactValue(val, depth + 1);
      }
    }
    return out;
  }

  return value;
}

export function redactLogEntry<T extends RedactableContext>(entry: T): T {
  return redactValue(entry) as T;
}

export function redactExportRow<T extends Record<string, unknown>>(row: T): T {
  return redactValue(row) as T;
}