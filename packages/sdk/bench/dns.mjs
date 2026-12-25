// Times DNS writes on large zones through the public API of the built package, with the DNS host
// mocked at `fetch`. Prints milliseconds per operation; the last line is the score: the sum of
// the medians. Zones are random on every run.
//
//   bun run build && node bench/dns.mjs
//
// The score includes the fake host's own time, which is printed as the floor.
import { createDnsClient } from "@opencoredev/domain-sdk";
import { namecheap } from "@opencoredev/domain-sdk/namecheap";
import { porkbun } from "@opencoredev/domain-sdk/porkbun";
import { spaceship } from "@opencoredev/domain-sdk/spaceship";

import {
  namecheapHost,
  porkbunHost,
  randomZone,
  seeded,
  spaceshipHost,
  wantedRecords,
} from "./hosts.mjs";

const random = seeded(Number(process.env.BENCH_SEED ?? Date.now()));
const SIZE = Number(process.env.BENCH_ZONE_SIZE ?? 500);
const ITERATIONS = 40;
const WARMUP = 15;

const hosts = {
  namecheap: [
    namecheapHost,
    (fetch) => namecheap({ apiUser: "u", apiKey: "k", clientIp: "192.0.2.1", fetch }),
  ],
  porkbun: [porkbunHost, (fetch) => porkbun({ apiKey: "a", secretApiKey: "b", fetch })],
  spaceship: [spaceshipHost, (fetch) => spaceship({ apiKey: "a", apiSecret: "b", fetch })],
};

const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
let score = 0;
for (const [name, [makeHost, makeProvider]] of Object.entries(hosts)) {
  const samples = { add: [], unchanged: [], replace: [], remove: [] };
  const hostTime = [];
  for (let iteration = 0; iteration < WARMUP + ITERATIONS; iteration += 1) {
    const wanted = wantedRecords(random);
    const taken = wanted[0].name.split(".")[0];
    const host = makeHost([...randomZone(random, SIZE)], { random });
    let inHost = 0;
    const client = createDnsClient({
      provider: makeProvider(async (url, init) => {
        const started = performance.now();
        const response = await host.fetch(url, init);
        inHost += performance.now() - started;
        return response;
      }),
    });
    const timed = async (step, run) => {
      const started = performance.now();
      const result = await run();
      if (iteration >= WARMUP) samples[step].push(performance.now() - started);
      return result;
    };
    const added = await timed("add", () => client.ensureRecords(wanted));
    const unchanged = await timed("unchanged", () => client.ensureRecords(wanted));
    const moved = [{ type: "A", name: `${taken}.example.com`, value: "192.0.2.77" }];
    const replaced = await timed("replace", () =>
      client.ensureRecords(moved, { onConflict: "replace" }),
    );
    await timed("remove", () => client.removeRecords([...moved, ...wanted.slice(1)]));
    const left = host.rows().length;
    if (added.length !== 3 || unchanged.length !== 3 || replaced.length !== 1 || left !== SIZE)
      throw new Error(`${name} returned a wrong result`);
    if (iteration >= WARMUP) hostTime.push(inHost);
  }
  const medians = Object.entries(samples).map(([step, values]) => [step, median(values)]);
  score += medians.reduce((sum, [, value]) => sum + value, 0);
  console.log(
    `${name.padEnd(10)} ${medians.map(([step, value]) => `${step} ${value.toFixed(2)}`).join("  ")}  (host ${median(hostTime).toFixed(2)})`,
  );
}
console.log(score.toFixed(3));
