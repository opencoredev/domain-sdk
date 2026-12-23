import { describe, expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { cloudflareSaaS } from "../../src/providers/cloudflare";
import { json, mockFetch } from "../helpers/fetch";

const hostname = {
  id: "023e105f4ecef8ad9ca31a8372d0c353",
  hostname: "app.customer.com",
  status: "pending",
  created_at: "2026-07-01T00:00:00Z",
  ownership_verification: {
    type: "txt",
    name: "_cf-custom-hostname.app.customer.com",
    value: "ownership-token",
  },
  ownership_verification_http: {
    http_url: "http://app.customer.com/.well-known/cf-custom-hostname-challenge/id",
    http_body: "body",
  },
  verification_errors: ["custom hostname does not CNAME to this zone."],
  ssl: {
    status: "pending_validation",
    validation_records: [
      {
        status: "pending",
        txt_name: "_acme-challenge.app.customer.com",
        txt_value: "certificate-token",
      },
    ],
  },
};

function setup() {
  return mockFetch((url, init) => {
    const method = init?.method ?? "GET";
    const base = "/client/v4/zones/zone_123/custom_hostnames";
    if (url.pathname === base && method === "POST")
      return json({ success: true, errors: [], messages: [], result: hostname }, 201);
    if (url.pathname === base && url.searchParams.has("hostname"))
      return json({ success: true, errors: [], messages: [], result: [] });
    if (url.pathname === base)
      return json({
        success: true,
        errors: [],
        messages: [],
        result: [hostname],
        result_info: { page: 1, total_pages: 1 },
      });
    if (url.pathname === `${base}/${hostname.id}` && method === "DELETE")
      return json({ success: true, errors: [], messages: [], result: {} });
    if (url.pathname === `${base}/${hostname.id}`)
      return json({ success: true, errors: [], messages: [], result: hostname });
    return json(
      { success: false, errors: [{ code: 1000, message: "Unhandled" }], result: null },
      500,
    );
  });
}

describe("Cloudflare for SaaS adapter", () => {
  test("keeps ownership, certificate, and routing records distinct", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "customers.example.net",
        fetch: mock.fetch,
      }),
    });
    const added = await client.add("app.customer.com");
    expect(added.status).toBe("pending_verification");
    expect(added.records.map((record) => record.purpose).sort()).toEqual([
      "certificate",
      "ownership",
      "routing",
    ]);
    expect(added.records.find((record) => record.purpose === "routing")?.value).toBe(
      "customers.example.net",
    );
    expect(added.verification.message).toContain("HTTP ownership validation");
  });

  test("lists detailed domains and removes idempotently", async () => {
    const mock = setup();
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    expect((await client.list()).domains).toHaveLength(1);
    await client.remove("absent.customer.com");
  });

  test("get and list read hostnames from the lookup without per-id requests", async () => {
    const mock = mockFetch((url) => {
      if (url.searchParams.has("hostname"))
        return json({ success: true, errors: [], messages: [], result: [hostname] });
      if (url.pathname === "/client/v4/zones/zone_123/custom_hostnames")
        return json({
          success: true,
          errors: [],
          messages: [],
          result: [hostname, { ...hostname, id: "second", hostname: "www.customer.com" }],
          result_info: { page: 1, total_pages: 2 },
        });
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const provider = cloudflareSaaS({
      apiToken: "token",
      zoneId: "zone_123",
      cnameTarget: "target.example.net",
      fetch: mock.fetch,
    });
    const context = { logger: {} };
    const found = await provider.get({ hostname: "app.customer.com" }, context);
    expect(found.id).toBe(hostname.id);
    expect(mock.calls).toHaveLength(1);
    const page = await provider.list!({ limit: 2 }, context);
    expect(page.domains.map((domain) => domain.hostname)).toEqual([
      "app.customer.com",
      "www.customer.com",
    ]);
    expect(page.nextCursor).toBe("2");
    expect(mock.calls).toHaveLength(2);
  });

  test("add only repeats the hostname lookup for incomplete matches", async () => {
    for (const first of [{ ...hostname, ssl: undefined }, { ...hostname, ssl: {} }, hostname]) {
      let lookups = 0;
      const mock = mockFetch(() =>
        json({ success: true, result: [++lookups === 1 ? first : hostname] }),
      );
      const client = createDomainClient({
        provider: cloudflareSaaS({
          apiToken: "token",
          zoneId: "zone_123",
          cnameTarget: "target.example.net",
          fetch: mock.fetch,
        }),
      });
      const added = await client.add(hostname.hostname);
      expect(added.records).toHaveLength(3);
      expect(mock.calls).toHaveLength(first === hostname ? 1 : 2);
    }
  });

  test("maps structured errors without leaking the token", async () => {
    const mock = mockFetch(() =>
      json({ success: false, errors: [{ code: 9109, message: "Invalid access token" }] }, 403),
    );
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "top-secret",
        zoneId: "zone",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    try {
      await client.get("app.customer.com");
    } catch (error) {
      expect(error).toMatchObject({ code: "PERMISSION_DENIED" });
      expect(JSON.stringify(error)).not.toContain("top-secret");
    }
  });

  test("classifies fallback origin failures as adapter configuration", async () => {
    const mock = mockFetch(() =>
      json(
        { success: false, errors: [{ code: 1406, message: "Fallback origin is not configured" }] },
        400,
      ),
    );
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({
      code: "INVALID_CONFIGURATION",
    });
  });

  test("preserves INVALID_CONFIGURATION when POST rejects fallback origin with HTTP 400", async () => {
    const mock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.searchParams.has("hostname"))
        return json({ success: true, errors: [], messages: [], result: [] });
      if (method === "POST")
        return json(
          {
            success: false,
            errors: [{ code: 1406, message: "The fallback origin is not active." }],
          },
          400,
        );
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({
      code: "INVALID_CONFIGURATION",
      statusCode: 400,
    });
    expect(mock.calls).toHaveLength(2);
  });

  test("preserves INVALID_CONFIGURATION when POST rejects custom origin with HTTP 400", async () => {
    const mock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.searchParams.has("hostname"))
        return json({ success: true, errors: [], messages: [], result: [] });
      if (method === "POST")
        return json(
          {
            success: false,
            errors: [{ code: 1414, message: "Custom origin server is not enabled for this zone." }],
          },
          400,
        );
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        customOriginServer: "origin.example.net",
        fetch: mock.fetch,
      }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({
      code: "INVALID_CONFIGURATION",
      statusCode: 400,
    });
    expect(mock.calls).toHaveLength(2);
  });

  test("preserves non-conflict HTTP 400 errors as REQUEST_FAILED instead of DOMAIN_CONFLICT", async () => {
    const mock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.searchParams.has("hostname"))
        return json({ success: true, errors: [], messages: [], result: [] });
      if (method === "POST")
        return json(
          { success: false, errors: [{ code: 1407, message: "Invalid custom hostname" }] },
          400,
        );
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({
      code: "REQUEST_FAILED",
      statusCode: 400,
    });
    expect(mock.calls).toHaveLength(2);
  });

  test("returns existing hostname on same-zone 409 race and throws DOMAIN_CONFLICT for other-zone conflicts", async () => {
    let lookups = 0;
    const raceMock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.searchParams.has("hostname")) {
        lookups += 1;
        return json({
          success: true,
          errors: [],
          messages: [],
          result: lookups === 1 ? [] : [hostname],
        });
      }
      if (method === "POST")
        return json(
          { success: false, errors: [{ code: 1406, message: "Duplicate custom hostname found." }] },
          409,
        );
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const raceClient = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        fetch: raceMock.fetch,
      }),
    });
    const resolved = await raceClient.add("app.customer.com");
    expect(resolved.id).toBe(hostname.id);
    expect(lookups).toBe(2);

    for (const status of [409, 400] as const) {
      const conflictMock = mockFetch((url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET" && url.searchParams.has("hostname"))
          return json({ success: true, errors: [], messages: [], result: [] });
        if (method === "POST")
          return json(
            {
              success: false,
              errors: [{ code: 1406, message: "Duplicate custom hostname found." }],
            },
            status,
          );
        return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
      });
      const conflictClient = createDomainClient({
        provider: cloudflareSaaS({
          apiToken: "token",
          zoneId: "zone_123",
          cnameTarget: "target.example.net",
          fetch: conflictMock.fetch,
        }),
      });
      await expect(conflictClient.add("app.customer.com")).rejects.toMatchObject({
        code: "DOMAIN_CONFLICT",
        statusCode: status,
      });
    }
  });

  test("preserves 409 conflict recovery when POST returns a non-JSON body", async () => {
    const mock = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.searchParams.has("hostname"))
        return json({ success: true, errors: [], messages: [], result: [] });
      if (method === "POST")
        return new Response("<html>409 Conflict</html>", {
          status: 409,
          headers: { "content-type": "text/html" },
        });
      return json({ success: false, errors: [{ code: 1000, message: "Unexpected" }] }, 500);
    });
    const client = createDomainClient({
      provider: cloudflareSaaS({
        apiToken: "token",
        zoneId: "zone_123",
        cnameTarget: "target.example.net",
        fetch: mock.fetch,
      }),
    });
    await expect(client.add("app.customer.com")).rejects.toMatchObject({
      code: "DOMAIN_CONFLICT",
      statusCode: 409,
    });
    expect(mock.calls).toHaveLength(3);
  });
});
