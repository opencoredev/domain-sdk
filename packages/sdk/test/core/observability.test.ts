import { describe, expect, test } from "bun:test";
import {
  createDnsClient,
  createDomainClient,
  DomainSdkError,
  type DnsOperationEvent,
  type DomainOperationEvent,
} from "../../src";
import { memoryDnsProvider, memoryProvider } from "../../src/testing";

const fakeClock = () => {
  let now = 1_000;
  return {
    advance: (ms: number) => {
      now += ms;
    },
    clock: {
      now: () => now,
      async sleep(ms: number) {
        now += ms;
      },
    },
  };
};

test("operation events never include unvalidated hostnames or zones", async () => {
  const events: (DomainOperationEvent | DnsOperationEvent)[] = [];
  const onOperation = (event: DomainOperationEvent | DnsOperationEvent) => events.push(event);
  const domains = createDomainClient({ provider: memoryProvider(), onOperation });
  const dns = createDnsClient({ provider: memoryDnsProvider(), onOperation });
  const zone = "https://example.com/private-marker?token=demo-marker";
  const records = [{ type: "TXT", name: "@", value: "test" }] as const;
  for (const operation of [
    domains.add,
    domains.get,
    domains.refresh,
    domains.verify,
    domains.remove,
  ])
    await expect(operation(zone)).rejects.toMatchObject({ code: "INVALID_HOSTNAME" });
  for (const request of [
    dns.getZone(zone),
    dns.listRecords(zone),
    dns.ensureRecords(records, { zone }),
    dns.removeRecords(records, { zone }),
  ])
    await expect(request).rejects.toMatchObject({ code: "INVALID_HOSTNAME" });
  await dns.ensureRecords([], { zone });
  await dns.removeRecords([], { zone });
  expect(events).toHaveLength(11);
  expect(JSON.stringify(events)).not.toContain("marker");
  for (const event of events) {
    expect(event.attempts).toBe(0);
    if ("zone" in event) expect(event.zone).toBe("");
    else expect(event.hostname).toBeUndefined();
  }
});

test.each(["ensureRecords", "removeRecords"] as const)(
  "%s keeps rejected record names out of tracing and preserves caller diagnostics",
  async (operation) => {
    const errors: DomainSdkError[] = [];
    const client = createDnsClient({
      provider: memoryDnsProvider(),
      onOperation(event) {
        if (event.outcome === "failure") errors.push(event.error);
      },
    });
    const zone = "example.com";
    for (const name of [
      "bücher/private-marker.example.com",
      "bücher\\private-marker.example.com",
      "private-marker.other.com",
      "private-marker..example.com",
      "private-marker." + "a".repeat(60).concat(".").repeat(4) + zone,
    ]) {
      await expect(
        client[operation]([{ type: "TXT", name, value: "test" }], { zone }),
      ).rejects.toMatchObject({ code: "INVALID_HOSTNAME", details: { name, zone } });
      const error = errors.pop();
      expect(error?.code).toBe("INVALID_HOSTNAME");
      expect(error?.message).not.toContain("private-marker");
      expect(JSON.stringify(error)).not.toContain("private-marker");
    }
  },
);

test("unsupported calls and empty writes retain only normalized identifiers", async () => {
  const provider = memoryProvider();
  const hosts: (string | undefined)[] = [];
  const domains = createDomainClient({
    provider: { ...provider, verify: undefined },
    onOperation: (event) => hosts.push(event.hostname),
  });
  const zones: string[] = [];
  const dns = createDnsClient({
    provider: memoryDnsProvider({ capabilities: { zoneInfo: false } }),
    onOperation: (event) => zones.push(event.zone),
  });
  for (const zone of ["https://example.com/private", "Example.COM."]) {
    await expect(domains.verify(zone)).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    await expect(dns.getZone(zone)).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    await dns.ensureRecords([], { zone });
  }
  expect(hosts).toEqual([undefined, "example.com"]);
  expect(zones).toEqual(["", "", "example.com", "example.com"]);
});

describe("DomainClient onOperation", () => {
  test("reports duration, attempts, and outcome for each operation", async () => {
    const memory = memoryProvider();
    const { clock, advance } = fakeClock();
    const events: DomainOperationEvent[] = [];
    const client = createDomainClient({
      provider: memory,
      clock,
      onOperation: (event) => events.push(event),
    });
    const add = memory.add.bind(memory);
    memory.add = async (input, context) => {
      advance(40);
      return add(input, context);
    };
    await client.add("app.customer.com");
    expect(events).toEqual([
      {
        operation: "add",
        provider: "memory",
        hostname: "app.customer.com",
        durationMs: 40,
        attempts: 1,
        outcome: "success",
      },
    ]);
  });

  test("counts retries and reports the normalized failure", async () => {
    const memory = memoryProvider();
    const { clock } = fakeClock();
    const events: DomainOperationEvent[] = [];
    const client = createDomainClient({
      provider: memory,
      clock,
      onOperation: (event) => events.push(event),
    });
    const unavailable = new DomainSdkError("PROVIDER_UNAVAILABLE", "Down.", {
      statusCode: 503,
      retryable: true,
      retryAfter: 100,
    });
    memory.get = () => Promise.reject(unavailable);
    await expect(client.get("app.customer.com")).rejects.toBe(unavailable);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      operation: "get",
      outcome: "failure",
      attempts: 3,
      durationMs: 200,
    });
    if (event?.outcome !== "failure") throw new Error("expected a failure event");
    expect(event.error).toBe(unavailable);
  });

  test("a throwing hook is logged and never changes the result", async () => {
    const warnings: string[] = [];
    const client = createDomainClient({
      provider: memoryProvider(),
      logger: { warn: (message) => warnings.push(message) },
      onOperation: () => {
        throw new Error("metrics backend down");
      },
    });
    expect((await client.add("app.customer.com")).hostname).toBe("app.customer.com");
    expect(warnings).toEqual(["Domain onOperation hook threw."]);
  });

  test("reports pre-dispatch validation and unsupported failures with zero attempts", async () => {
    const events: DomainOperationEvent[] = [];
    const memory = memoryProvider();
    const noList = {
      ...memory,
      list: undefined,
      capabilities: { ...memory.capabilities, list: false },
    };
    const client = createDomainClient({
      provider: noList,
      onOperation: (event) => events.push(event),
    });
    await expect(client.get("not a hostname")).rejects.toMatchObject({ code: "INVALID_HOSTNAME" });
    await expect(client.list()).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
    expect(
      events.map(({ operation, outcome, attempts }) => ({ operation, outcome, attempts })),
    ).toEqual([
      { operation: "get", outcome: "failure", attempts: 0 },
      { operation: "list", outcome: "failure", attempts: 0 },
    ]);
  });
});

describe("DnsClient onOperation", () => {
  test("reports each DNS operation with its zone", async () => {
    const events: DnsOperationEvent[] = [];
    const dns = createDnsClient({
      provider: memoryDnsProvider(),
      onOperation: (event) => events.push(event),
    });
    await dns.ensureRecords([{ type: "TXT", name: "_verify.example.com", value: "token" }]);
    await dns.listRecords("example.com");
    await expect(
      dns.ensureRecords([{ type: "A", name: "app.example.com", value: "192.0.2.1", ttl: 5 }]),
    ).rejects.toMatchObject({ code: "INVALID_CONFIGURATION" });
    expect(
      events.map(({ operation, zone, outcome, attempts }) => ({
        operation,
        zone,
        outcome,
        attempts,
      })),
    ).toEqual([
      { operation: "ensureRecords", zone: "example.com", outcome: "success", attempts: 1 },
      { operation: "listRecords", zone: "example.com", outcome: "success", attempts: 1 },
      { operation: "ensureRecords", zone: "example.com", outcome: "failure", attempts: 1 },
    ]);
    for (const event of events) expect(event.durationMs).toBeGreaterThanOrEqual(0);
  });
});
