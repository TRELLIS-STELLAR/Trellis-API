import { ForbiddenException, UnauthorizedException } from "../common/errors/app.exception";
import { Role } from "../common/guard/roles.enum";
import { ApiKeyCidrGuard } from "./api-key-cidr-policy";

describe("ApiKeyCidrGuard (#513)", () => {
  it("allows matching CIDR IPs, blocks mismatches, and auto-revokes on threshold", () => {
    const guard = new ApiKeyCidrGuard();
    guard.registerKey({
      keyId: "key-1",
      cidrs: ["10.20.0.0/16"],
      revoked: false,
      anomalyCount: 0,
      anomalyThreshold: 2,
    });

    expect(() => guard.authorizeRequest("key-1", "10.20.5.42")).not.toThrow();
    expect(() => guard.authorizeRequest("key-1", "192.168.1.10")).toThrow(ForbiddenException);
    expect(guard.getPolicy("key-1")?.revoked).toBe(false);

    expect(() => guard.authorizeRequest("key-1", "192.168.1.11")).toThrow(ForbiddenException);
    expect(guard.getPolicy("key-1")?.revoked).toBe(true);

    // Even valid IP is now rejected until admin restores.
    expect(() => guard.authorizeRequest("key-1", "10.20.5.42")).toThrow(/auto-revoked/);

    expect(() => guard.restoreKey([Role.USER], "key-1")).toThrow(ForbiddenException);
    guard.restoreKey([Role.ADMIN], "key-1");
    expect(() => guard.authorizeRequest("key-1", "10.20.5.42")).not.toThrow();
    expect(() => guard.authorizeRequest("missing", "10.0.0.1")).toThrow(UnauthorizedException);
  });
});
