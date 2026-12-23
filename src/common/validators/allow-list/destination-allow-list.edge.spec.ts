import {
  DestinationAllowListService,
  DestinationNotAllowedError,
  DestinationPolicy,
  webhookDestinationPolicy,
} from "./destination-allow-list";

/** Edge cases for strict destination allow-listing (#549). */

class FakeDnsAllowList extends DestinationAllowListService {
  answers: Record<string, string[]> = {};
  lookups: string[] = [];
  protected async resolve(hostname: string): Promise<string[]> {
    this.lookups.push(hostname);
    return this.answers[hostname] ?? ["93.184.216.34"];
  }
}

function service(env: Record<string, string> = {}) {
  return new FakeDnsAllowList({ get: (k: string) => env[k] } as never);
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as DestinationNotAllowedError).code;
  }
}

describe("destination allow-list edge cases", () => {
  it.each([
    ["https://user:pw@hooks.example.com/", "DESTINATION_CREDENTIALS_NOT_ALLOWED"],
    ["https://hooks.example.com:8443/", "DESTINATION_PORT_NOT_ALLOWED"],
    ["https://2130706433/", "DESTINATION_IP_LITERAL_NOT_ALLOWED"],
    ["https://[::1]/", "DESTINATION_IP_LITERAL_NOT_ALLOWED"],
    ["https://localhost/", "DESTINATION_HOST_NOT_ALLOWED"],
    ["https://billing.internal/", "DESTINATION_HOST_NOT_ALLOWED"],
    ["https://intranet/", "DESTINATION_HOST_NOT_ALLOWED"],
    ["https://hooks.example.com\\@evil.com/", "DESTINATION_INVALID"],
    ["https://hooks.example.com/\n", "DESTINATION_INVALID"],
    ["not a url", "DESTINATION_INVALID"],
  ])("rejects %j with %s and never reaches DNS", async (input, code) => {
    const allowList = service();
    expect(await codeOf(allowList.validate(input))).toBe(code);
    expect(allowList.lookups).toEqual([]);
  });

  it("blocks a host when any one of its DNS answers is private", async () => {
    const allowList = service();
    allowList.answers["hooks.example.com"] = ["93.184.216.34", "10.0.0.5"];
    expect(await codeOf(allowList.validate("https://hooks.example.com/"))).toBe(
      "DESTINATION_PRIVATE_ADDRESS",
    );
  });

  it("does not match the apex domain against a wildcard-only allow-list", async () => {
    const allowList = service({ WEBHOOK_DESTINATION_ALLOWED_HOSTS: "*.example.com" });
    expect(await codeOf(allowList.validate("https://example.com/"))).toBe(
      "DESTINATION_HOST_NOT_ALLOWED",
    );
    await expect(allowList.validate("https://a.example.com/")).resolves.toBeDefined();
  });

  it("fails closed when hosts are required but none are configured", async () => {
    const policy: DestinationPolicy = {
      ...webhookDestinationPolicy(() => undefined),
      requireHosts: true,
      hosts: [],
    };
    expect(await codeOf(service().validate("https://hooks.example.com/", policy))).toBe(
      "DESTINATION_HOST_NOT_ALLOWED",
    );
  });

  it("skips DNS and returns no addresses when the policy disables resolution", async () => {
    const allowList = service();
    const policy: DestinationPolicy = {
      ...webhookDestinationPolicy(() => undefined),
      resolveDns: false,
    };
    const result = await allowList.validate("https://hooks.example.com./x#f", policy);
    expect(result.addresses).toEqual([]);
    expect(result.hostname).toBe("hooks.example.com");
    expect(result.url.includes("#")).toBe(false);
    expect(allowList.lookups).toEqual([]);
  });
});
