import { MAX_REDACTION_DEPTH, redactSensitive } from "./redaction";

describe("privacy redaction for logs and exports", () => {
  it("redacts sensitive keys in log payloads (normal path)", () => {
    const log = { user: "u1", password: "p", wallet: "G...", meta: { apiToken: "t", ok: 1 } };
    expect(redactSensitive(log)).toEqual({
      user: "u1",
      password: "[REDACTED]",
      wallet: "[REDACTED]",
      meta: { apiToken: "[REDACTED]", ok: 1 },
    });
  });

  it("redacts sensitive keys inside exported arrays", () => {
    const rows = [{ id: 1, seedPhrase: "a b c" }, { id: 2, txHash: "abc" }];
    expect(redactSensitive(rows)).toEqual([
      { id: 1, seedPhrase: "[REDACTED]" },
      { id: 2, txHash: "[REDACTED]" },
    ]);
  });

  it("does not mutate the input (retry-safe)", () => {
    const input = { secret: "s" };
    redactSensitive(input);
    redactSensitive(input);
    expect(input.secret).toBe("s");
  });

  it("collapses deeply nested failure payloads", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < MAX_REDACTION_DEPTH + 2; i++) deep = { n: deep };
    expect(JSON.stringify(redactSensitive(deep))).toContain("[MAX_DEPTH]");
  });
});
