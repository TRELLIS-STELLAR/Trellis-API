import { ForbiddenException } from "../errors/app.exception";
import { Role } from "../guard/roles.enum";
import { executeWithOutageFallback } from "./dependency-fallback";

describe("executeWithOutageFallback (#595)", () => {
  it("recovers on retry when dependency is transient and falls back on sustained outage", async () => {
    let calls = 0;
    const recovered = await executeWithOutageFallback(
      [Role.ADMIN],
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("Transient 503");
        return "live-data";
      },
      async () => "cached-data",
      { maxAttempts: 2 },
    );
    expect(recovered).toEqual({ value: "live-data", degraded: false, attempts: 2 });

    const degraded = await executeWithOutageFallback(
      [Role.ADMIN],
      async () => {
        throw new Error("Upstream down");
      },
      async () => "cached-data",
      { maxAttempts: 2 },
    );
    expect(degraded).toEqual({ value: "cached-data", degraded: true, attempts: 2 });
  });

  it("enforces authorization", async () => {
    await expect(
      executeWithOutageFallback([Role.USER], async () => "ok", async () => "fb"),
    ).rejects.toThrow(ForbiddenException);
  });
});
