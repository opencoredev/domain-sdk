import { expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { vercel } from "../../src/providers/vercel";
import { createMockDnsRecord, memoryProvider } from "../../src/testing";
import { json, mockFetch } from "../helpers/fetch";

test("a required routing record survives an earlier optional copy", async () => {
  const required = createMockDnsRecord();
  const optional = { ...required, required: false };
  const provider = memoryProvider({ records: [optional, required, optional] });
  const domain = await createDomainClient({ provider }).add(required.name);
  expect(domain.records).toEqual([required]);
  expect(optional.required).toBe(false);
});

test("Vercel keeps rank-one addresses required regardless of recommendation order", async () => {
  const name = "example.com";
  const value = "192.0.2.1";
  for (const ranks of [[2, 1], [1, 2], [2]]) {
    const mock = mockFetch((url) =>
      url.pathname.endsWith("/config")
        ? json({
            misconfigured: true,
            recommendedIPv4: ranks.map((rank) => ({ rank, value: [value] })),
          })
        : json({ name, verified: true }),
    );
    const provider = vercel({ token: "fixture", projectId: "fixture", fetch: mock.fetch });
    const domain = await createDomainClient({ provider }).get(name);
    expect(domain.records).toMatchObject([{ type: "A", name, value, required: ranks.includes(1) }]);
  }
});
