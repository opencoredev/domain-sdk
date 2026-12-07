import { describe, expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { vercel } from "../../src/providers/vercel";
import { json, mockFetch } from "../helpers/fetch";

const projectDomain = {
  name: "app.customer.com",
  apexName: "customer.com",
  projectId: "prj_123",
  verified: false,
  verification: [
    {
      type: "TXT",
      domain: "_vercel.app.customer.com",
      value: "vc-domain-verify=token",
      reason: "Pending ownership verification",
    },
  ],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
};
const configuration = {
  configuredBy: null,
  acceptedChallenges: [],
  recommendedIPv4: [],
  recommendedCNAME: [{ rank: 1, value: "cname.vercel-dns.com" }],
  misconfigured: true,
};

function setup(overrides?: { addStatus?: number }) {
  return mockFetch((url, init) => {
    const method = init?.method ?? "GET";
    if (url.pathname === "/v10/projects/prj_123/domains" && method === "POST")
      return json(
        overrides?.addStatus
          ? { error: { code: "not_modified", message: "already exists" } }
          : projectDomain,
        overrides?.addStatus ?? 200,
      );
    if (url.pathname === "/v9/projects/prj_123/domains/app.customer.com/verify")
      return json({ ...projectDomain, verified: true });
    if (url.pathname === "/v9/projects/prj_123/domains/app.customer.com" && method === "DELETE")
      return json("ok");
    if (url.pathname === "/v9/projects/prj_123/domains/app.customer.com")
      return json(projectDomain);
    if (url.pathname === "/v9/projects/prj_123/domains")
      return json({ domains: [projectDomain], pagination: { count: 1, next: null, prev: null } });
    if (url.pathname === "/v6/domains/app.customer.com/config") return json(configuration);
    return json({ error: { message: `Unhandled ${method} ${url.pathname}` } }, 500);
  });
}

describe("Vercel adapter", () => {
  test("normalizes add, get, list, verify, and remove", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: vercel({
        token: "token",
        projectId: "prj_123",
        teamId: "team_123",
        fetch: mock.fetch,
      }),
    });
    const added = await client.add("app.customer.com");
    expect(added.status).toBe("pending_verification");
    expect(added.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "CNAME",
          value: "cname.vercel-dns.com",
          purpose: "routing",
        }),
        expect.objectContaining({
          type: "TXT",
          value: "vc-domain-verify=token",
          purpose: "ownership",
        }),
      ]),
    );
    expect((await client.get("app.customer.com")).status).toBe("pending_verification");
    expect((await client.list()).domains).toHaveLength(1);
    const verified = await client.verify("app.customer.com");
    expect(verified.verification.status).toBe("verified");
    await client.remove("app.customer.com");
    expect(mock.calls.every((call) => call.url.includes("teamId=team_123"))).toBe(true);
  });

  test("covers the wildcard lifecycle", async () => {
    const wildcardDomain = { ...projectDomain, name: "*.customer.com", apexName: "customer.com" };
    const mock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (url.pathname === "/v10/projects/prj_123/domains" && method === "POST")
        return json(wildcardDomain);
      if (url.pathname === "/v9/projects/prj_123/domains/*.customer.com/verify")
        return json({ ...wildcardDomain, verified: true });
      if (url.pathname === "/v9/projects/prj_123/domains/*.customer.com" && method === "DELETE")
        return json("ok");
      if (url.pathname === "/v9/projects/prj_123/domains/*.customer.com")
        return json(wildcardDomain);
      if (url.pathname === "/v9/projects/prj_123/domains")
        return json({
          domains: [wildcardDomain],
          pagination: { count: 1, next: null, prev: null },
        });
      if (url.pathname === "/v6/domains/*.customer.com/config") return json(configuration);
      return json({ error: { message: `Unhandled ${method} ${url.pathname}` } }, 500);
    });
    const client = createDomainClient({
      provider: vercel({ token: "secret", projectId: "prj_123", fetch: mock.fetch }),
    });

    const added = await client.add("*.customer.com");
    expect(added.hostname).toBe("*.customer.com");
    expect(JSON.parse(String(mock.calls[0]?.init?.body))).toEqual({ name: "*.customer.com" });
    expect((await client.get("*.customer.com")).hostname).toBe("*.customer.com");
    expect((await client.refresh("*.customer.com")).hostname).toBe("*.customer.com");
    const verified = await client.verify("*.customer.com");
    expect(verified.hostname).toBe("*.customer.com");
    expect(verified.verification.status).toBe("verified");
    expect((await client.list()).domains.map((domain) => domain.hostname)).toEqual([
      "*.customer.com",
    ]);
    await client.remove("*.customer.com");

    const paths = mock.calls.map((call) => new URL(call.url).pathname);
    expect(paths).toContain("/v9/projects/prj_123/domains/*.customer.com/verify");
    expect(paths).toContain("/v6/domains/*.customer.com/config");
    expect(paths.every((path) => !path.includes("%2A"))).toBe(true);
    expect(
      mock.calls.some(
        (call) =>
          call.init?.method === "DELETE" &&
          new URL(call.url).pathname === "/v9/projects/prj_123/domains/*.customer.com",
      ),
    ).toBe(true);
  });

  test("turns same-project duplicate add into get", async () => {
    const mock = setup({ addStatus: 400 });
    const client = createDomainClient({
      provider: vercel({ token: "secret", projectId: "prj_123", fetch: mock.fetch }),
    });
    expect((await client.add("app.customer.com")).id).toBe("prj_123:app.customer.com");
  });

  test("lists domain configs concurrently, capped at five, in order", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `d${index}.customer.com`);
    let active = 0;
    let peak = 0;
    const mock = mockFetch(async (url) => {
      if (url.pathname === "/v9/projects/prj_123/domains")
        return json({
          domains: names.map((name) => ({ ...projectDomain, name, verified: true })),
          pagination: { next: null },
        });
      const name = /^\/v6\/domains\/(.+)\/config$/.exec(url.pathname)?.[1];
      if (!name) return json({ error: { message: "Unhandled" } }, 500);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20 - names.indexOf(name)));
      active -= 1;
      return json({ ...configuration, misconfigured: name === "d3.customer.com" });
    });
    const provider = vercel({ token: "token", projectId: "prj_123", fetch: mock.fetch });
    const page = await provider.list!({ limit: 20 }, { logger: {} });
    expect(page.domains.map((domain) => domain.hostname)).toEqual(names);
    expect(page.domains.map((domain) => domain.status)).toEqual(
      names.map((name) => (name === "d3.customer.com" ? "misconfigured" : "active")),
    );
    expect(peak).toBe(5);
  });

  test("stops starting config lookups after one fails", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `d${index}.customer.com`);
    let configCalls = 0;
    const mock = mockFetch(async (url) => {
      if (url.pathname === "/v9/projects/prj_123/domains")
        return json({
          domains: names.map((name) => ({ ...projectDomain, name, verified: true })),
          pagination: { next: null },
        });
      configCalls += 1;
      if (url.pathname === "/v6/domains/d0.customer.com/config")
        return json({ error: { message: "rate limited" } }, 429);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return json(configuration);
    });
    const provider = vercel({ token: "token", projectId: "prj_123", fetch: mock.fetch });
    await expect(provider.list!({ limit: 20 }, { logger: {} })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(configCalls).toBe(5);
  });

  test("normalizes rate limits", async () => {
    const mock = mockFetch(() =>
      json({ error: { message: "slow down" } }, 429, { "retry-after": "3" }),
    );
    const client = createDomainClient({
      provider: vercel({ token: "secret", projectId: "prj_123", fetch: mock.fetch }),
      retry: { maxAttempts: 1 },
    });
    await expect(client.get("app.customer.com")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      retryAfter: 3000,
    });
  });

  test("normalizes authentication, provider availability, and malformed bodies", async () => {
    for (const [status, code] of [
      [401, "AUTHENTICATION_FAILED"],
      [503, "PROVIDER_UNAVAILABLE"],
    ] as const) {
      const mock = mockFetch(() => json({ error: { message: "provider failure" } }, status));
      const client = createDomainClient({
        provider: vercel({ token: "secret", projectId: "prj_123", fetch: mock.fetch }),
      });
      await expect(client.get("app.customer.com")).rejects.toMatchObject({ code });
    }
    const malformed = mockFetch((url) =>
      url.pathname.includes("/config") ? json(configuration) : json({ name: "app.customer.com" }),
    );
    const client = createDomainClient({
      provider: vercel({ token: "secret", projectId: "prj_123", fetch: malformed.fetch }),
    });
    await expect(client.get("app.customer.com")).rejects.toMatchObject({ code: "REQUEST_FAILED" });
  });

  test("does not claim a duplicate from another project", async () => {
    const mock = mockFetch((url, init) => {
      if (url.pathname === "/v10/projects/prj_123/domains" && init?.method === "POST")
        return json({ error: { code: "not_modified", message: "already exists" } }, 400);
      if (url.pathname.includes("/domains/app.customer.com"))
        return json({ ...projectDomain, projectId: "prj_other" });
      return json(configuration);
    });
    const client = createDomainClient({
      provider: vercel({ token: "secret", projectId: "prj_123", fetch: mock.fetch }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({ code: "DOMAIN_CONFLICT" });
  });

  test("paginates through all project domains once using until", async () => {
    const allDomains = Array.from({ length: 7 }, (_, index) => ({
      ...projectDomain,
      name: `d${index + 1}.customer.com`,
      verified: true,
      createdAt: 1_700_000_000_000 + (index + 1) * 1_000,
      updatedAt: 1_700_000_000_000 + (index + 1) * 1_000,
    }));
    const listQueries: URLSearchParams[] = [];
    const mock = mockFetch((url) => {
      if (url.pathname === "/v9/projects/prj_123/domains") {
        listQueries.push(url.searchParams);
        const order = url.searchParams.get("order") ?? "DESC";
        const limit = Number(url.searchParams.get("limit") ?? "20");
        const since = url.searchParams.get("since");
        const until = url.searchParams.get("until");
        let filtered = [...allDomains].sort((a, b) =>
          order === "ASC" ? a.createdAt - b.createdAt : b.createdAt - a.createdAt,
        );
        if (since !== null) {
          const sinceTs = Number(since);
          filtered = filtered.filter((domain) => domain.createdAt > sinceTs);
        }
        if (until !== null) {
          const untilTs = Number(until);
          filtered = filtered.filter((domain) => domain.createdAt < untilTs);
        }
        const page = filtered.slice(0, limit);
        const hasMore = filtered.length > limit;
        return json({
          domains: page,
          pagination: {
            count: page.length,
            next: hasMore ? page[page.length - 1]!.createdAt : null,
            prev: page[0]?.createdAt ?? null,
          },
        });
      }
      if (/^\/v6\/domains\/d\d+\.customer\.com\/config$/.test(url.pathname))
        return json({ ...configuration, misconfigured: false });
      return json({ error: { message: `Unhandled ${url.pathname}` } }, 500);
    });
    const client = createDomainClient({
      provider: vercel({ token: "token", projectId: "prj_123", fetch: mock.fetch }),
    });

    const seen: string[] = [];
    let cursor: string | undefined;
    let lastNextCursor: string | undefined;
    for (let pageCount = 0; pageCount < 10; pageCount += 1) {
      const page = await client.list({ limit: 3, cursor });
      seen.push(...page.domains.map((domain) => domain.hostname));
      lastNextCursor = page.nextCursor;
      cursor = page.nextCursor;
      if (!cursor) break;
    }

    expect(lastNextCursor).toBeUndefined();
    expect(seen).toEqual([
      "d7.customer.com",
      "d6.customer.com",
      "d5.customer.com",
      "d4.customer.com",
      "d3.customer.com",
      "d2.customer.com",
      "d1.customer.com",
    ]);
    expect(listQueries).toHaveLength(3);
    expect(listQueries[0]?.get("since")).toBeNull();
    expect(listQueries[0]?.get("until")).toBeNull();
    expect(listQueries[1]?.get("since")).toBeNull();
    expect(listQueries[1]?.get("until")).toBe(String(1_700_000_005_000));
    expect(listQueries[2]?.get("since")).toBeNull();
    expect(listQueries[2]?.get("until")).toBe(String(1_700_000_002_000));
  });
});
