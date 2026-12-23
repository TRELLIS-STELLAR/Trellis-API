import { ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";

export interface FallbackResult<T> {
  value: T;
  degraded: boolean;
  attempts: number;
}

export async function executeWithOutageFallback<T>(
  roles: Role[],
  primary: () => Promise<T>,
  fallback: () => Promise<T>,
  options: { maxAttempts?: number } = {},
): Promise<FallbackResult<T>> {
  if (!hasPermission(roles, Permission.SYSTEM_ADMIN)) {
    throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
  }

  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  let attempts = 0;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const value = await primary();
      return { value, degraded: false, attempts };
    } catch {
      if (attempts >= maxAttempts) {
        const value = await fallback();
        return { value, degraded: true, attempts };
      }
    }
  }

  const value = await fallback();
  return { value, degraded: true, attempts };
}
