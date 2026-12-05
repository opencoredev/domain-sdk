import { describe, expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { netlify } from "../../src/providers/netlify";
import { json, mockFetch } from "../helpers/fetch";

function setup(
  initialAliases = ["existing.customer.com"],
  certificateDomains: unknown[] = ["existing.customer.com"],
  certificateState = "issued",
) {
  let aliases = [...initialAliases];
  const mock = mockFetch((url, init) => {
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/v1/sites/site_123/ssl")
      return json({
        state: certificateState,
        domains: certificateDomains,
        created_at: "2026-01-01T00:00:00.000Z",
        expires_at: "2026-12-31T00:00:00.000Z",
      });
    if (url.pathname === "/api/v1/sites/site_123" && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { domain_aliases: string[] };
      aliases = body.domain_aliases;
      return json({
        id: "site_123",
        name: "domain-sdk",
        custom_domain: "primary.example.com",
        domain_aliases: aliases,
        url: "https://domain-sdk.netlify.app",
      });
    }
    if (url.pathname === "/api/v1/sites/site_123")
      return json({
        id: "site_123",
        name: "domain-sdk",
        custom_domain: "primary.example.com",
        domain_aliases: aliases,
        url: "https://domain-sdk.netlify.app",
      });
    return json({ message: `Unhandled ${method} ${url.pathname}` }, 500);
  });
  return { ...mock, aliases: () => aliases };
}

describe("Netlify adapter", () => {
  test("manages aliases without changing the primary domain", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: mock.fetch }),
    });

    expect((await client.get("existing.customer.com")).status).toBe("active");
    const added = await client.add("app.customer.com");
    expect(added.records[0]).toMatchObject({
      type: "CNAME",
      value: "domain-sdk.netlify.app",
    });
    expect(mock.aliases()).toEqual(["existing.customer.com", "app.customer.com"]);
    expect((await client.list({ limit: 1 })).nextCursor).toBe("1");
    await client.remove("app.customer.com");
    await client.remove("app.customer.com");
    expect(mock.aliases()).toEqual(["existing.customer.com"]);
    const patchBodies = mock.calls
      .filter((call) => call.init?.method === "PATCH")
      .map((call) => JSON.parse(String(call.init?.body)) as Record<string, unknown>);
    expect(patchBodies.every((body) => !("custom_domain" in body))).toBe(true);
  });

  test("returns an apex routing instruction", async () => {
    const mock = setup(["customer.com"]);
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: mock.fetch }),
    });
    expect((await client.get("customer.com")).records[0]).toMatchObject({
      type: "ALIAS",
      value: "apex-loadbalancer.netlify.com",
    });
  });

  test("validates configuration, cursors, and missing aliases", async () => {
    expect(() => netlify({ accessToken: "token", siteId: "" })).toThrow();
    const mock = setup();
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: mock.fetch }),
    });
    await expect(client.get("missing.customer.com")).rejects.toMatchObject({
      code: "DOMAIN_NOT_FOUND",
    });
    await expect(client.list({ cursor: "nope" })).rejects.toMatchObject({
      code: "REQUEST_FAILED",
    });
  });

  test("concurrent adds and removes on one site keep every alias", async () => {
    const mock = setup(["existing.customer.com", "old.customer.com"]);
    // Delay every response so unserialized calls would all read the same alias list first.
    const slowFetch: typeof mock.fetch = async (input, init) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return mock.fetch(input, init);
    };
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: slowFetch }),
    });
    await Promise.all([
      client.add("a.customer.com"),
      client.add("b.customer.com"),
      client.remove("old.customer.com"),
      client.add("c.customer.com"),
    ]);
    expect(mock.aliases()).toEqual([
      "existing.customer.com",
      "a.customer.com",
      "b.customer.com",
      "c.customer.com",
    ]);
  });

  test("a queued call that aborts is released at once and never runs", async () => {
    const mock = setup();
    let releaseFirst: (() => void) | undefined;
    let held = false;
    const gatedFetch: typeof mock.fetch = async (input, init) => {
      if (init?.method === "PATCH" && !held) {
        held = true;
        await new Promise<void>((resolve) => (releaseFirst = resolve));
      }
      return mock.fetch(input, init);
    };
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: gatedFetch }),
    });
    const first = client.add("a.customer.com");
    while (!releaseFirst) await new Promise((resolve) => setTimeout(resolve, 1));
    const controller = new AbortController();
    const second = client.add("b.customer.com", { signal: controller.signal });
    controller.abort();
    await expect(second).rejects.toMatchObject({ code: "ABORTED" });
    releaseFirst();
    await first;
    await client.add("c.customer.com");
    expect(mock.aliases()).toEqual(["existing.customer.com", "a.customer.com", "c.customer.com"]);
  });

  test("a failed alias update does not block later calls", async () => {
    const mock = setup();
    let failNextPatch = true;
    const flakyFetch: typeof mock.fetch = async (input, init) => {
      if (init?.method === "PATCH" && failNextPatch) {
        failNextPatch = false;
        return new Response(JSON.stringify({ message: "nope" }), { status: 422 });
      }
      return mock.fetch(input, init);
    };
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: flakyFetch }),
    });
    const [first, second] = await Promise.allSettled([
      client.add("a.customer.com"),
      client.add("b.customer.com"),
    ]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(mock.aliases()).toEqual(["existing.customer.com", "b.customer.com"]);
  });

  test("matches wildcard certificates against a single DNS label only", async () => {
    const mock = setup(
      ["app.customer.com", "a.b.customer.com", "customer.com"],
      ["*.customer.com"],
    );
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: mock.fetch }),
    });

    const singleLabel = await client.get("app.customer.com");
    expect(singleLabel.certificate.status).toBe("active");
    expect(singleLabel.status).toBe("active");

    const multiLabel = await client.refresh("a.b.customer.com");
    expect(multiLabel.certificate.status).toBe("pending");
    expect(multiLabel.status).toBe("pending_dns");
    expect(multiLabel.verification.status).toBe("pending");
    expect(multiLabel.records[0]?.status).toBe("pending");
    expect(multiLabel.certificate.issuedAt).toBeUndefined();
    expect(multiLabel.certificate.expiresAt).toBeUndefined();

    const apex = await client.get("customer.com");
    expect(apex.certificate.status).toBe("pending");
    expect(apex.status).toBe("pending_dns");
  });

  test("covers multi-label subdomains with exact matches and nested wildcards", async () => {
    for (const state of ["issued", "active", "ready"]) {
      const exactMock = setup(["a.b.customer.com"], ["a.b.customer.com"], state);
      const exactClient = createDomainClient({
        provider: netlify({ accessToken: "token", siteId: "site_123", fetch: exactMock.fetch }),
      });
      const exact = await exactClient.refresh("a.b.customer.com");
      expect(exact.certificate.status).toBe("active");
      expect(exact.status).toBe("active");

      const nestedMock = setup(
        ["a.b.customer.com", "x.a.b.customer.com", "b.customer.com"],
        ["*.b.customer.com"],
        state,
      );
      const nestedClient = createDomainClient({
        provider: netlify({ accessToken: "token", siteId: "site_123", fetch: nestedMock.fetch }),
      });
      const nested = await nestedClient.refresh("a.b.customer.com");
      expect(nested.certificate.status).toBe("active");
      expect(nested.status).toBe("active");
      expect((await nestedClient.get("x.a.b.customer.com")).certificate.status).toBe("pending");
      expect((await nestedClient.get("b.customer.com")).certificate.status).toBe("pending");
    }
  });

  test("handles certificate case, trailing dots, and malformed wildcard or empty-label edge cases", async () => {
    const normalizedMock = setup(
      ["app.customer.com", "a.b.customer.com"],
      ["*.Customer.COM.", "A.B.Customer.COM."],
    );
    const normalizedClient = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: normalizedMock.fetch }),
    });
    expect((await normalizedClient.get("app.customer.com")).certificate.status).toBe("active");
    expect((await normalizedClient.get("a.b.customer.com")).certificate.status).toBe("active");

    const malformedMock = setup(
      ["app.customer.com", "customer.com"],
      ["*.", "*.com", "*..customer.com", "*.*.customer.com"],
    );
    const malformedClient = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: malformedMock.fetch }),
    });
    expect((await malformedClient.get("app.customer.com")).certificate.status).toBe("pending");
    expect((await malformedClient.get("customer.com")).certificate.status).toBe("pending");

    const emptyLabelMock = setup([".customer.com", "app.customer.com"], ["*.customer.com"]);
    const emptyLabelClient = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: emptyLabelMock.fetch }),
    });
    const listed = await emptyLabelClient.list();
    const emptyLabel = listed.domains.find((d) => d.hostname === ".customer.com");
    const validLabel = listed.domains.find((d) => d.hostname === "app.customer.com");
    expect(emptyLabel?.certificate.status).toBe("pending");
    expect(emptyLabel?.status).toBe("pending_dns");
    expect(validLabel?.certificate.status).toBe("active");
  });

  test("rejects non-string certificate domains with REQUEST_FAILED", async () => {
    const mock = setup(["app.customer.com"], [null]);
    const client = createDomainClient({
      provider: netlify({ accessToken: "token", siteId: "site_123", fetch: mock.fetch }),
    });
    await expect(client.get("app.customer.com")).rejects.toMatchObject({
      code: "REQUEST_FAILED",
      provider: "netlify",
    });
  });
});
