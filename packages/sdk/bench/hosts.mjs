// Stateful fake DNS hosts behind a mocked fetch, shared by the DNS benchmark and the parity check.
// Every random choice comes from the seeded generator, so two builds can replay the same inputs.

export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const word = (random) => Math.floor(random() * 0xffffff).toString(36);

/** A zone with the record mix of a SaaS customer domain. Names are zone-relative. */
export function randomZone(random, size) {
  const records = [
    { type: "A", name: "@", value: "192.0.2.10" },
    { type: "MX", name: "@", value: "mail.example.net.", priority: 10 },
    { type: "TXT", name: "@", value: 'v=spf1 include:"_spf.example.net" & <all>' },
    { type: "CAA", name: "@", value: '0 issue "letsencrypt.org"' },
  ];
  while (records.length < size) {
    const name = `${word(random)}-${records.length}`;
    const kind = random();
    if (kind < 0.35)
      records.push({ type: "A", name, value: `10.0.${records.length % 256}.${(size * 7) % 256}` });
    else if (kind < 0.45)
      records.push({ type: "AAAA", name, value: `2001:DB8:0:0::${records.length.toString(16)}` });
    else if (kind < 0.75)
      records.push({ type: "CNAME", name, value: `${word(random)}.Target.example.net.` });
    else if (kind < 0.95)
      records.push({ type: "TXT", name: `_v.${name}`, value: `token="${word(random)}" & ok` });
    else records.push({ type: "MX", name, value: `mx-${word(random)}.example.net`, priority: 20 });
  }
  return records.slice(0, size);
}

export function wantedRecords(random, zone = "example.com") {
  const id = word(random);
  return [
    { type: "CNAME", name: `app-${id}.${zone}`, value: "cname.vercel-dns.com" },
    { type: "TXT", name: `_vercel.${zone}`, value: `vc-domain-verify=app-${id}.${zone},${id}` },
    { type: "A", name: `www-${id}.${zone}`, value: "76.76.21.21" },
  ];
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const escapeXml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * `mutate(rows, write, random)` may change the stored rows after a write, to drive verification
 * failures and rollback. `reorder` returns rows in a new order after every write, as real hosts do.
 */
export function namecheapHost(records, { random, mutate, reorder = true } = {}) {
  let next = 1;
  let writes = 0;
  let rows = records.map((record) => ({ id: next++, ttl: 1800, ...record }));
  const envelope = (body) =>
    new Response(
      `<?xml version="1.0" encoding="utf-8"?>\r\n<ApiResponse Status="OK" xmlns="http://api.namecheap.com/xml.response">\r\n  <Errors />\r\n  <CommandResponse>\r\n    ${body}\r\n  </CommandResponse>\r\n</ApiResponse>`,
    );
  const fetch = async (_url, init) => {
    // A Map, because URLSearchParams lookups are linear and would dominate a large zone.
    const form = new Map(new URLSearchParams(init.body));
    if (form.get("Command") === "namecheap.domains.dns.setHosts") {
      rows = [];
      for (let index = 1; form.has(`HostName${index}`); index += 1)
        rows.push({
          id: next++,
          name: form.get(`HostName${index}`),
          type: form.get(`RecordType${index}`),
          value: form.get(`Address${index}`),
          ttl: form.get(`TTL${index}`),
          priority: form.get(`MXPref${index}`) ?? undefined,
        });
      if (reorder) rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      writes += 1;
      if (mutate) rows = mutate(rows, writes, random);
      return envelope('<DomainDNSSetHostsResult Domain="example.com" IsSuccess="true" />');
    }
    return envelope(
      `<DomainDNSGetHostsResult Domain="example.com" EmailType="FWD" IsUsingOurDNS="true">\r\n${rows
        .map(
          (row) =>
            `      <host HostId="${row.id}" Name="${escapeXml(row.name)}" Type="${row.type}" Address="${escapeXml(row.value)}"${row.priority === undefined ? "" : ` MXPref="${row.priority}"`} TTL="${row.ttl}" AssociatedAppTitle="" FriendlyName="" IsActive="true" IsDDNSEnabled="false" />`,
        )
        .join("\r\n")}\r\n    </DomainDNSGetHostsResult>`,
    );
  };
  return { fetch, rows: () => rows.map(({ id: _id, ...row }) => row) };
}

export function porkbunHost(records, { random, mutate } = {}) {
  let next = 1;
  let writes = 0;
  const absolute = (name) => (name === "@" || !name ? "example.com" : `${name}.example.com`);
  let rows = records.map((record) => ({
    id: String(next++),
    name: absolute(record.name),
    type: record.type,
    content: record.value,
    ttl: "600",
    prio: record.priority === undefined ? null : String(record.priority),
  }));
  const fetch = async (url, init) => {
    const [, action, , id] = new URL(url).pathname
      .split("/dns/")[1]
      .match(/^(\w+)\/([^/]+)\/?(.*)$/);
    if (action === "retrieve") return json({ status: "SUCCESS", records: rows });
    if (action === "create") {
      const body = JSON.parse(init.body);
      rows = [
        ...rows,
        {
          id: String(next++),
          name: absolute(body.name),
          type: body.type,
          content: body.content,
          ttl: String(body.ttl),
          prio: null,
        },
      ];
    } else rows = rows.filter((row) => row.id !== id);
    writes += 1;
    if (mutate) rows = mutate(rows, writes, random);
    return json({ status: "SUCCESS" });
  };
  return { fetch, rows: () => rows.map(({ id: _id, ...row }) => row) };
}

export function spaceshipHost(records, { random, mutate } = {}) {
  let writes = 0;
  const fields = ({ type, value, priority }) => {
    if (type === "A" || type === "AAAA") return { address: value };
    if (type === "CNAME") return { cname: value };
    if (type === "MX") return { exchange: value, preference: priority };
    if (type === "CAA") return { flag: 0, tag: "issue", value: "letsencrypt.org" };
    return { value };
  };
  let rows = records.map((record) => ({
    type: record.type,
    name: record.name,
    ttl: 3600,
    group: { type: "custom" },
    ...fields(record),
  }));
  const identity = ({ ttl: _ttl, group: _group, ...row }) =>
    JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
  const fetch = async (url, init) => {
    const { searchParams } = new URL(url);
    const method = init.method ?? "GET";
    if (method === "GET") {
      const skip = Number(searchParams.get("skip"));
      return json({ items: rows.slice(skip, skip + 100), total: rows.length });
    }
    const body = JSON.parse(init.body);
    if (method === "PUT")
      rows = [...rows, ...body.items.map((item) => ({ ...item, group: { type: "custom" } }))];
    else {
      const removed = new Set(body.map(identity));
      rows = rows.filter((row) => !removed.has(identity(row)));
    }
    writes += 1;
    if (mutate) rows = mutate(rows, writes, random);
    return json({});
  };
  return { fetch, rows: () => rows };
}
