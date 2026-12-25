// Replays random DNS work against two builds of the package and fails on any difference in
// results, errors, requests sent, or the zone left behind.
//
//   node bench/parity.mjs <old dist> <new dist> [cases]
//
// A share of the cases make the fake host drop, rewrite, or add records after a write, so
// verification failures and rollback are compared too.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  namecheapHost,
  porkbunHost,
  randomZone,
  seeded,
  spaceshipHost,
  wantedRecords,
} from "./hosts.mjs";

const [oldDist, newDist, count = "600"] = process.argv.slice(2);
const load = async (dist) => {
  const entry = (path) => import(pathToFileURL(join(resolve(dist), path)).href);
  return {
    ...(await entry("index.js")),
    ...(await entry("providers/namecheap/index.js")),
    ...(await entry("providers/porkbun/index.js")),
    ...(await entry("providers/spaceship/index.js")),
    ...(await entry("providers/netlify/index.js")),
    ...(await entry("providers/bunny/index.js")),
  };
};
const [before, after] = [await load(oldDist), await load(newDist)];

const faults = [
  undefined,
  undefined,
  (rows) => rows.slice(1),
  (rows, _write, random) => rows.filter(() => random() > 0.02),
  (rows, write) => (write === 1 ? [...rows].reverse().slice(1) : rows),
  (rows, write) => (write === 1 ? [...rows, { ...rows[0] }] : rows),
  (rows, write) =>
    write === 1
      ? rows.map((row, index) => (index === rows.length - 1 ? { ...row, ttl: 77 } : row))
      : rows,
  (rows, write) =>
    write === 1 ? rows.filter((row) => !String(row.name).startsWith("app-")) : rows,
];

const describe = (error) => ({
  name: error?.name,
  code: error?.code,
  message: error?.message,
  provider: error?.provider,
  statusCode: error?.statusCode,
  retryable: error?.retryable,
  retryAfter: error?.retryAfter,
  details: error?.details,
  cause: error?.cause ? describe(error.cause) : undefined,
});

async function replay(sdk, seed) {
  const random = seeded(seed);
  const trace = [];
  const attempt = async (run) => {
    try {
      trace.push({ value: await run() });
    } catch (error) {
      trace.push({ error: describe(error) });
    }
  };
  const [makeHost, makeProvider] = [
    [
      namecheapHost,
      (fetch) => sdk.namecheap({ apiUser: "u", apiKey: "k", clientIp: "192.0.2.1", fetch }),
    ],
    [porkbunHost, (fetch) => sdk.porkbun({ apiKey: "a", secretApiKey: "b", fetch })],
    [spaceshipHost, (fetch) => sdk.spaceship({ apiKey: "a", apiSecret: "b", fetch })],
  ][seed % 3];
  const zone = randomZone(random, 4 + Math.floor(random() * 60));
  const wanted = wantedRecords(random);
  const label = wanted[0].name.split(".")[0];
  if (random() < 0.4) zone.push({ type: "A", name: label, value: "192.0.2.3" });
  if (random() < 0.3) zone.push({ type: "TXT", name: "_vercel", value: "old & stale" });
  if (random() < 0.3) zone.push({ ...zone[5 % zone.length] });
  if (random() < 0.2) zone.push({ type: "URL301", name: label, value: "http://x.example/?a=1&b" });
  const host = makeHost(zone, {
    random,
    mutate: faults[Math.floor(random() * faults.length)],
    reorder: random() < 0.7,
  });
  const requests = [];
  const client = sdk.createDnsClient({
    retry: { maxAttempts: 2, baseDelayMs: 0 },
    provider: makeProvider(async (url, init) => {
      requests.push([String(url), init.method, init.body]);
      return host.fetch(url, init);
    }),
  });
  const onConflict = random() < 0.6 ? "replace" : "error";
  await attempt(() => client.listRecords("example.com"));
  await attempt(() => client.ensureRecords(wanted, { onConflict }));
  await attempt(() => client.ensureRecords(wanted, { zone: "example.com", onConflict }));
  await attempt(() =>
    client.ensureRecords(
      [
        { type: "AAAA", name: `${label}.example.com.`, value: "2001:db8::0:1" },
        { type: "CAA", name: "@", value: '0 ISSUE "letsencrypt.org"' },
      ],
      { zone: "Example.com", onConflict },
    ),
  );
  await attempt(() => client.removeRecords([wanted[1], { ...wanted[2], name: "WWW.example.com" }]));
  // Porkbun sends a random idempotency key in a header, which is not recorded above.
  return JSON.stringify({ trace, requests, rows: host.rows() });
}

const names = [
  ["app.customer.com", "customer.com", "shop.example.co.uk", "example.co.uk", "a.b.c.kawasaki.jp"],
  ["foo.netlify.app", "netlify.app", "city.kawasaki.jp", "x.github.io", "xn--bcher-kva.de"],
  ["shop.www.2na.am", "mailerpage.io", "a.compute.amazonaws.com", "x.www.ck", "www.ck", "test"],
].flat();

async function domains(sdk) {
  const fetchNetlify = async (url) =>
    Response.json(
      url.endsWith("/ssl")
        ? { state: "issued", domains: names }
        : { id: "s", name: "n", domain_aliases: names, url: "https://n.netlify.app" },
    );
  const fetchBunny = async () =>
    Response.json({ Id: 1, Name: "z", Hostnames: names.map((Value, Id) => ({ Id, Value })) });
  const out = [];
  for (const provider of [
    sdk.netlify({ accessToken: "x", siteId: "s", fetch: fetchNetlify }),
    sdk.bunny({ apiKey: "x", pullZoneId: 1, fetch: fetchBunny }),
  ])
    for (const hostname of names)
      out.push(
        await sdk
          .createDomainClient({ provider })
          .get(hostname)
          .catch((error) => describe(error)),
      );
  // Zone inference and the Namecheap SLD/TLD split both read the public suffix list.
  for (const name of [...names, "exa%6dple.com", "127.1", "bücher.de", "*.foo.co.uk"]) {
    const bodies = [];
    const provider = sdk.namecheap({
      apiUser: "u",
      apiKey: "k",
      clientIp: "192.0.2.1",
      fetch: async (_url, init) => {
        bodies.push(init.body);
        return new Response("<ApiResponse Status='ERROR'><Errors/></ApiResponse>");
      },
    });
    const client = sdk.createDnsClient({ provider, retry: { maxAttempts: 1 } });
    out.push(
      await client
        .ensureRecords([{ type: "TXT", name, value: "x" }])
        .catch((error) => describe(error)),
      await client.listRecords(name).catch((error) => describe(error)),
      bodies,
    );
  }
  return JSON.stringify(out);
}

if ((await domains(before)) !== (await domains(after)))
  throw new Error("domain or public suffix results differ");
const start = Number(process.env.BENCH_SEED ?? Date.now() % 1e9);
let failures = 0;
for (let index = 0; index < Number(count); index += 1) {
  const [left, right] = [await replay(before, start + index), await replay(after, start + index)];
  if (left.includes('"error"')) failures += 1;
  if (left !== right) {
    console.error(
      `seed ${start + index} differs\n--- old\n${left.slice(0, 3000)}\n--- new\n${right.slice(0, 3000)}`,
    );
    process.exit(1);
  }
}
console.log(`parity: ${count} cases match, ${failures} of them with errors (seed ${start})`);
