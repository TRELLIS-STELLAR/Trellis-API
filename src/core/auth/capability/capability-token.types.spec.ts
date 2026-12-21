import {
  CAPABILITY_ACTION_POLICIES,
  CAPABILITY_CLOCK_SKEW_SECONDS,
  CapabilityAction,
  DEFAULT_CAPABILITY_TTL_SECONDS,
  isCapabilityAction,
  MAX_CAPABILITY_TOKEN_LENGTH,
  MAX_CAPABILITY_TTL_SECONDS,
  MIN_CAPABILITY_TTL_SECONDS,
} from "./capability-token.types";

describe("capability grant policy (#543)", () => {
  it("keeps the default lifetime inside the minimum and maximum bounds", () => {
    expect(MIN_CAPABILITY_TTL_SECONDS).toBeGreaterThan(0);
    expect(DEFAULT_CAPABILITY_TTL_SECONDS).toBeGreaterThanOrEqual(MIN_CAPABILITY_TTL_SECONDS);
    expect(DEFAULT_CAPABILITY_TTL_SECONDS).toBeLessThanOrEqual(MAX_CAPABILITY_TTL_SECONDS);
    expect(CAPABILITY_CLOCK_SKEW_SECONDS).toBeLessThan(MIN_CAPABILITY_TTL_SECONDS);
    expect(MAX_CAPABILITY_TOKEN_LENGTH).toBeGreaterThan(0);
  });

  it("defines a policy for every grantable action and no others", () => {
    const actions = Object.values(CapabilityAction);
    expect(Object.keys(CAPABILITY_ACTION_POLICIES).sort()).toEqual([...actions].sort());
    for (const action of actions) {
      expect(isCapabilityAction(action)).toBe(true);
      expect(CAPABILITY_ACTION_POLICIES[action].description.length).toBeGreaterThan(0);
    }
  });

  it("binds revocation to one resource and leaves creation unbound", () => {
    expect(CAPABILITY_ACTION_POLICIES[CapabilityAction.API_KEY_REVOKE].resourceBound).toBe(true);
    expect(CAPABILITY_ACTION_POLICIES[CapabilityAction.API_KEY_CREATE].resourceBound).toBe(false);
  });

  it("rejects unknown, inherited and non-string actions", () => {
    for (const value of ["", "admin.everything", "toString", "__proto__", 42, null, undefined, {}]) {
      expect(isCapabilityAction(value)).toBe(false);
    }
  });

  it("freezes the policy table so a grant cannot be widened at runtime", () => {
    expect(Object.isFrozen(CAPABILITY_ACTION_POLICIES)).toBe(true);
  });
});
