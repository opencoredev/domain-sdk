import { expect, test } from "bun:test";
import {
  createDnsClient,
  createDomainClient,
  normalizeRecordName,
  type DnsProvider,
  type DomainProvider,
} from "../../src";
import { bunny } from "../../src/providers/bunny";
import { cloudflareSaaS } from "../../src/providers/cloudflare";
import { namecheap } from "../../src/providers/namecheap";
import { netlify } from "../../src/providers/netlify";
import { porkbun } from "../../src/providers/porkbun";
import { railway } from "../../src/providers/railway";
import { render } from "../../src/providers/render";
import { spaceship } from "../../src/providers/spaceship";
import { vercel } from "../../src/providers/vercel";
import { memoryProvider } from "../../src/testing";
import { json, mockFetch } from "../helpers/fetch";

const hostname = "app.example.com";
const retry = { maxDelayMs: 0 };

test("a backslash path cannot verify the hostname before it", async () => {
  const provider = memoryProvider();
  const client = createDomainClient({ provider });
  await client.add(hostname);
  await expect(client.verify(hostname + "\\extra")).rejects.toMatchObject({
    code: "INVALID_HOSTNAME",
  });
  expect(provider.calls.some((call) => call.operation === "verify")).toBe(false);
  expect((await client.get(hostname)).verification.status).toBe("pending");
});

test("internationalized record labels reject paths before URL normalization", () => {
  expect(() => normalizeRecordName("bücher\\extra.example.com", "example.com")).toThrow();
});

const key = "offline-fixture";
const projectId = "project";
const serviceId = "service";
type Adapter = (fetch: ReturnType<typeof mockFetch>["fetch"]) => DomainProvider | DnsProvider;
const providers: Record<string, Adapter> = {
  bunny: (fetch) => bunny({ apiKey: key, pullZoneId: 123, fetch }),
  cloudflare: (fetch) =>
    cloudflareSaaS({ apiToken: key, zoneId: "zone", cnameTarget: "edge.example.com", fetch }),
  netlify: (fetch) => netlify({ accessToken: key, siteId: "site", fetch }),
  railway: (fetch) =>
    railway({
      token: key,
      tokenType: "project",
      projectId,
      environmentId: "env",
      serviceId,
      fetch,
    }),
  render: (fetch) => render({ apiKey: key, serviceId, fetch }),
  vercel: (fetch) => vercel({ token: key, projectId, fetch }),
  namecheap: (fetch) => namecheap({ apiKey: key, apiUser: "user", clientIp: "192.0.2.1", fetch }),
  porkbun: (fetch) => porkbun({ apiKey: key, secretApiKey: key, fetch }),
  spaceship: (fetch) => spaceship({ apiKey: key, apiSecret: key, fetch }),
};

test.each(Object.entries(providers))(
  "%s refuses authenticated redirects to another origin",
  async (id, makeProvider) => {
    let forwarded = 0;
    let authenticated = 0;
    using target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        forwarded++;
        return json({});
      },
    });
    using origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (
          [...request.headers.values()].some((value) => value.includes(key)) ||
          (await request.text()).includes(key)
        )
          authenticated++;
        return Response.redirect(target.url, 307);
      },
    });
    const local = mockFetch((url, init) =>
      url.pathname.endsWith("/ssl") ? json({}, 404) : fetch(origin.url, init),
    );
    const provider = makeProvider(local.fetch);
    const result =
      "listRecords" in provider
        ? createDnsClient({ provider, retry }).listRecords("example.com")
        : id === "render"
          ? createDomainClient({ provider, retry }).remove(hostname)
          : createDomainClient({ provider, retry }).list();
    const failure = await result.catch((error: unknown) => error);
    expect({ authenticated, forwarded }).toEqual({ authenticated: 1, forwarded: 0 });
    expect(failure).toMatchObject({
      code: "REQUEST_FAILED",
      provider: id,
      statusCode: 307,
      retryable: false,
    });
  },
);

test("a lost write response does not repeat a domain mutation", async () => {
  const mock = mockFetch(() => {
    throw new TypeError("socket closed");
  });
  const provider = vercel({ token: key, projectId, fetch: mock.fetch });
  await expect(createDomainClient({ provider, retry }).add(hostname)).rejects.toMatchObject({
    code: "PROVIDER_UNAVAILABLE",
  });
  expect(mock.calls).toHaveLength(1);
});

test("a rate-limited write retries once, but a failed follow-up read never replays it", async () => {
  let posts = 0;
  const mock = mockFetch((_, init) => {
    if (init?.method !== "POST") return json({}, 429);
    if (++posts === 1) return json({}, 429, { "retry-after": "20" });
    return json({ name: hostname, verified: true });
  });
  const sleeps: number[] = [];
  const provider = vercel({ token: key, projectId, fetch: mock.fetch });
  const client = createDomainClient({
    provider,
    clock: { now: () => 0, sleep: async (ms) => void sleeps.push(ms) },
  });
  await expect(client.verify(hostname)).rejects.toMatchObject({ code: "RATE_LIMITED" });
  expect(posts).toBe(2);
  expect(sleeps).toEqual([10_000]);
});

test("retries a failed zone lookup but never replays a certificate request made by GET", async () => {
  let reads = 0;
  let requests = 0;
  const mock = mockFetch((url) => {
    if (url.pathname.endsWith("/loadFreeCertificate")) {
      requests++;
      return json({}, 503);
    }
    if (++reads === 1) return json({}, 503);
    return json({ Id: 123, Name: "site", Hostnames: [{ Value: hostname }] });
  });
  const provider = bunny({ apiKey: key, pullZoneId: 123, fetch: mock.fetch });
  await expect(createDomainClient({ provider, retry }).verify(hostname)).rejects.toMatchObject({
    code: "PROVIDER_UNAVAILABLE",
  });
  expect({ reads, requests }).toEqual({ reads: 2, requests: 1 });
});

const record = { type: "TXT", name: hostname, value: "example" } as const;
const existing = { id: "1", name: "app", type: record.type, content: record.value, ttl: 600 };

function porkbunClient(handler: Parameters<typeof mockFetch>[0]) {
  const provider = porkbun({ apiKey: key, secretApiKey: key, fetch: mockFetch(handler).fetch });
  return createDnsClient({ provider, retry });
}

test("a DNS delete with an ambiguous outcome is not repeated", async () => {
  let deletes = 0;
  const client = porkbunClient(({ pathname }) => {
    if (!pathname.includes("/delete/")) return json({ status: "SUCCESS", records: [existing] });
    deletes++;
    return json({}, 503);
  });
  await expect(client.removeRecords([record])).rejects.toMatchObject({
    code: "PROVIDER_UNAVAILABLE",
  });
  expect(deletes).toBe(1);
});

test("a lost DNS create response does not send another create with a fresh idempotency key", async () => {
  let creates = 0;
  const client = porkbunClient(({ pathname }) => {
    if (pathname.includes("/create/")) {
      creates++;
      throw new TypeError("socket closed");
    }
    return json({ status: "SUCCESS", records: [] });
  });
  await expect(client.ensureRecords([record])).rejects.toMatchObject({
    code: "PROVIDER_UNAVAILABLE",
  });
  expect(creates).toBe(1);
});

test("a redirected Porkbun create can already have applied and needs rollback", async () => {
  let present = false;
  let creates = 0;
  const client = porkbunClient(({ pathname }) => {
    if (pathname.includes("/create/")) {
      creates++;
      present = true;
      return Response.redirect("https://example.com/redirect", 307);
    }
    if (pathname.endsWith("/delete/example.com/1")) present = false;
    return json({ status: "SUCCESS", records: present ? [existing] : [] });
  });
  await expect(client.ensureRecords([record])).rejects.toMatchObject({
    code: "REQUEST_FAILED",
    statusCode: 307,
    details: { restored: true },
  });
  expect({ creates, present }).toEqual({ creates: 1, present: false });
});

test("a confirmed add can retry after verification fails and rollback succeeds", async () => {
  let present = false;
  let reads = 0;
  let creates = 0;
  const client = porkbunClient(({ pathname }) => {
    if (pathname.includes("/create/")) {
      creates++;
      present = true;
    } else if (pathname.includes("/delete/")) {
      present = false;
    } else if (++reads === 2) return json({}, 503);
    return json({ status: "SUCCESS", records: present ? [existing] : [] });
  });
  const records = await client.ensureRecords([record]);
  expect(records).toHaveLength(1);
  expect(creates).toBe(2);
});

test("a DNS delete explicitly rate limited in a 200 reply still retries", async () => {
  let deletes = 0;
  const client = porkbunClient(({ pathname }) => {
    if (!pathname.includes("/delete/")) return json({ status: "SUCCESS", records: [existing] });
    return ++deletes === 1
      ? json({ status: "ERROR", message: "Rate limit" })
      : json({ status: "SUCCESS" });
  });
  await client.removeRecords([record]);
  expect(deletes).toBe(2);
});

test("Porkbun re-reads the zone after a 429 partway through removal", async () => {
  const cname = { id: "2", name: "www", type: "CNAME", content: "edge.example.net", ttl: 600 };
  let records = [cname, existing];
  let limited = false;
  const calls: string[] = [];
  const client = porkbunClient(({ pathname }) => {
    if (!pathname.includes("/delete/")) {
      calls.push("list");
      return json({ status: "SUCCESS", records });
    }
    const id = pathname.split("/").at(-1);
    calls.push(`delete ${id}`);
    if (id === existing.id && !limited) {
      limited = true;
      return json({ status: "ERROR" }, 429, { "retry-after": "1" });
    }
    records = records.filter((item) => item.id !== id);
    return json({ status: "SUCCESS" });
  });
  await client.removeRecords([
    { type: "CNAME", name: "www.example.com", value: cname.content },
    record,
  ]);
  expect(calls).toEqual(["list", "delete 2", "delete 1", "list", "delete 1"]);
  expect(records).toEqual([]);
});
