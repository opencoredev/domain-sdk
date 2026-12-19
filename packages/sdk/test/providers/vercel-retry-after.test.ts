import { expect, test } from "bun:test";
import { createDomainClient } from "../../src";
import { vercel } from "../../src/providers/vercel";
import { json, mockFetch } from "../helpers/fetch";

const busy = (status: number) =>
  new Response("Please wait", { status, headers: { "retry-after": "3" } });

test("a plain-text rate limit retains its delay and honors the attempt budget", async () => {
  const mock = mockFetch(() => busy(429));
  const sleeps: number[] = [];
  const client = createDomainClient({
    provider: vercel({ token: "fixture", projectId: "fixture", fetch: mock.fetch }),
    retry: { maxAttempts: 2 },
    clock: { now: () => 0, sleep: async (ms) => void sleeps.push(ms) },
  });
  await expect(client.list()).rejects.toMatchObject({
    code: "RATE_LIMITED",
    statusCode: 429,
    retryable: true,
    retryAfter: 3_000,
  });
  expect(mock.calls).toHaveLength(2);
  expect(sleeps).toEqual([3_000]);
});

test("polling respects Retry-After on a plain-text outage", async () => {
  const name = "app.example.com";
  let now = 0;
  const polls: number[] = [];
  const mock = mockFetch((url) => {
    if (url.pathname.endsWith("/config")) return json({ misconfigured: false });
    polls.push(now);
    return polls.length === 1 ? busy(503) : json({ name, verified: true });
  });
  const client = createDomainClient({
    provider: vercel({ token: "fixture", projectId: "fixture", fetch: mock.fetch }),
    clock: {
      now: () => now,
      async sleep(ms) {
        now += ms;
      },
    },
  });
  const domain = await client.waitUntilActive(name, { intervalMs: 1_000, timeoutMs: 5_000 });
  expect(domain.status).toBe("active");
  expect(polls).toEqual([0, 3_000]);
});
