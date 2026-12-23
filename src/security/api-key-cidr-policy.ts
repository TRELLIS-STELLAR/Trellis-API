import { ForbiddenException, UnauthorizedException } from "../common/errors/app.exception";
import { Permission, Role, hasPermission } from "../common/guard/roles.enum";

export interface ApiKeyPolicy {
  keyId: string;
  cidrs: string[];
  revoked: boolean;
  anomalyCount: number;
  anomalyThreshold: number;
}

function ipToInt(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

export function isIpInCidr(ip: string, cidr: string): boolean {
  const [base, prefixStr] = cidr.split("/");
  const ipInt = ipToInt(ip);
  const baseInt = ipToInt(base);
  const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
  if (ipInt === null || baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export class ApiKeyCidrGuard {
  private readonly policies = new Map<string, ApiKeyPolicy>();

  registerKey(policy: ApiKeyPolicy) {
    this.policies.set(policy.keyId, { ...policy });
  }

  authorizeRequest(keyId: string, sourceIp: string): void {
    const policy = this.policies.get(keyId);
    if (!policy) {
      throw new UnauthorizedException("Unknown API key");
    }
    if (policy.revoked) {
      throw new ForbiddenException("API key has been auto-revoked due to anomalies");
    }

    const allowed = policy.cidrs.some((cidr) => isIpInCidr(sourceIp, cidr));
    if (!allowed) {
      policy.anomalyCount += 1;
      if (policy.anomalyCount >= policy.anomalyThreshold) {
        policy.revoked = true;
      }
      throw new ForbiddenException(`Source IP ${sourceIp} is outside key CIDR allowlist`);
    }
  }

  restoreKey(actorRoles: Role[], keyId: string): void {
    if (!hasPermission(actorRoles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Only SYSTEM_ADMIN can restore revoked API keys");
    }
    const policy = this.policies.get(keyId);
    if (policy) {
      policy.revoked = false;
      policy.anomalyCount = 0;
    }
  }

  getPolicy(keyId: string): ApiKeyPolicy | undefined {
    return this.policies.get(keyId);
  }
}
