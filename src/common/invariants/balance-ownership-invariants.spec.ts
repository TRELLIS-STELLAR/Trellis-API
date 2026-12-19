import { BadRequestException, ForbiddenException } from "../errors/app.exception";
import { Permission, Role, hasPermission } from "../guard/roles.enum";

export interface BalanceOwnershipState {
  ownerId: string;
  available: number;
  reserved: number;
  totalSupply: number;
}

export function assertBalanceAndOwnershipInvariants(
  actorId: string,
  roles: Role[],
  state: BalanceOwnershipState,
): void {
  if (state.ownerId !== actorId && !hasPermission(roles, Permission.SYSTEM_ADMIN)) {
    throw new ForbiddenException("Actor does not own account");
  }
  if (state.available < 0 || state.reserved < 0) {
    throw new BadRequestException("Balances cannot be negative");
  }
  if (state.available + state.reserved !== state.totalSupply) {
    throw new BadRequestException("Balance conservation invariant violated");
  }
}

describe("Balance & Ownership Invariants (#596)", () => {
  it("passes valid conservation invariant and rejects negative or mismatched totals", () => {
    expect(() =>
      assertBalanceAndOwnershipInvariants("alice", [Role.USER], {
        ownerId: "alice",
        available: 70,
        reserved: 30,
        totalSupply: 100,
      }),
    ).not.toThrow();

    expect(() =>
      assertBalanceAndOwnershipInvariants("alice", [Role.USER], {
        ownerId: "alice",
        available: -5,
        reserved: 105,
        totalSupply: 100,
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      assertBalanceAndOwnershipInvariants("alice", [Role.USER], {
        ownerId: "alice",
        available: 60,
        reserved: 30,
        totalSupply: 100,
      }),
    ).toThrow(/conservation/);

    expect(() =>
      assertBalanceAndOwnershipInvariants("mallory", [Role.USER], {
        ownerId: "alice",
        available: 70,
        reserved: 30,
        totalSupply: 100,
      }),
    ).toThrow(ForbiddenException);
  });
});
