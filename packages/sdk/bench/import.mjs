// Times a cold start of the built package, each run in a fresh Node.js process, the way a
// serverless function pays for it: `import` the entries an app uses, then make the first call with
// `fetch` mocked. The first call counts, so work moved out of the import does not disappear.
// Prints the medians; the last line is the score, the sum of both over all apps.
//
//   bun run build && node bench/import.mjs
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNS = Number(process.env.BENCH_RUNS ?? 25);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = "@opencoredev/domain-sdk";
const reply = (body) => `async () => new Response(${JSON.stringify(JSON.stringify(body))})`;
const site = {
  id: "s",
  name: "n",
  domain_aliases: ["app.customer.co.uk"],
  state: "x",
  domains: [],
};
const project = { name: "app.customer.co.uk", apexName: "customer.co.uk", verified: true };
const hosts = `<ApiResponse Status="OK"><CommandResponse><DomainDNSGetHostsResult IsUsingOurDNS="true"/></CommandResponse></ApiResponse>`;
const vercel = `vercel({ token: "t", projectId: "p", fetch: ${reply(project)} })`;
const get = (provider) =>
  `await createDomainClient({ provider: ${provider} }).get("app.customer.co.uk")`;
const apps = [
  [["/vercel"], get(vercel)],
  [
    ["/cloudflare"],
    get(
      `cloudflareSaaS({ apiToken: "t", zoneId: "z", cnameTarget: "a.example.net", fetch: ${reply({ success: true, result: [{ id: "1", hostname: "app.customer.co.uk", status: "active", ssl: { status: "active" } }] })} })`,
    ),
  ],
  [["/netlify"], get(`netlify({ accessToken: "t", siteId: "s", fetch: ${reply(site)} })`)],
  [
    ["/vercel", "/porkbun"],
    `${get(vercel)}; await createDnsClient({ provider: porkbun({ apiKey: "a", secretApiKey: "b", fetch: ${reply({ status: "SUCCESS", records: [] })} }) }).listRecords("customer.co.uk")`,
  ],
  [
    ["/vercel", "/namecheap"],
    `${get(vercel)}; await createDnsClient({ provider: namecheap({ apiUser: "u", apiKey: "k", clientIp: "192.0.2.1", fetch: async () => new Response(${JSON.stringify(hosts)}) }) }).listRecords("customer.co.uk")`,
  ],
];

const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
const samples = apps.map(() => ({ load: [], call: [] }));
// Interleave the apps so a slow moment on the machine does not land on one of them.
for (let run = 0; run < RUNS + 2; run += 1)
  for (const [index, [entries, call]] of apps.entries()) {
    const names = ["", ...entries].map((entry) => PACKAGE + entry);
    // Warm up Response first: loading Node.js's own fetch classes is not the SDK's cost.
    const script = `await new Response("{}").text();
      const started = performance.now();
      const modules = await Promise.all(${JSON.stringify(names)}.map((name) => import(name)));
      const loaded = performance.now();
      const { createDomainClient, createDnsClient, vercel, cloudflareSaaS, netlify, porkbun, namecheap } =
        Object.assign({}, ...modules);
      ${call};
      console.log(JSON.stringify([loaded - started, performance.now() - loaded]));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      encoding: "utf8",
    });
    if (child.status !== 0) throw new Error(child.stderr);
    if (run < 2) continue;
    const [load, first] = JSON.parse(child.stdout);
    samples[index].load.push(load);
    samples[index].call.push(first);
  }
let score = 0;
for (const [index, [entries]] of apps.entries()) {
  const [load, call] = [median(samples[index].load), median(samples[index].call)];
  score += load + call;
  console.log(
    `import ${load.toFixed(2).padStart(6)}  first call ${call.toFixed(2).padStart(6)}  root ${entries.join(" ")}`,
  );
}
console.log(score.toFixed(3));
