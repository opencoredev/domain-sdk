## @opencoredev/domain-sdk@0.4.0

### Protect operation metrics, cancel queued DNS writes and avoid duplicate provider reads

#### Operation metrics and DNS cancellation

Rejected hostnames and zones no longer appear in operation events. DNS writes canceled while waiting for a zone lock reject with `ABORTED` before the active writer finishes. An active write still holds the lock through rollback.

#### Write retries and redirects

The SDK no longer automatically retries a write when the provider may have applied it. Check the domain or DNS records at the provider before retrying. An acknowledged DNS addition can still retry after a transient verification failure if the SDK confirms a clean rollback.

Provider requests now reject HTTP redirects so credentials stay with the original endpoint.

#### Provider reads

Railway reuses complete domain matches during add, get, refresh and polling. Cloudflare reuses complete matches during add and same-zone conflict recovery. Bunny skips a second pull-zone read when verification requires no write.

### Speed up DNS writes on large zones and most cold starts

#### DNS writes on large zones

DNS calls spend less CPU time on zones with hundreds of records. On a 500-record Namecheap zone, adding records is about three times faster, and replacing or removing them is about twice as fast. Porkbun and Spaceship improve less. Requests, results and errors stay the same.

#### Cold starts

The public suffix list now loads on the first lookup that needs it instead of on every import. An app that never looks up a suffix, such as one that uses the Vercel or Cloudflare adapter, starts about 3 ms sooner. If an app's first call needs the list, as with the Netlify or Namecheap adapter, that first call takes about 2 ms longer, but total startup time stays about the same.

### Fix provider pagination, error codes, certificate matching and polling deadlines

#### Provider fixes

- Vercel `list()` sends its cursor as `until`, so later pages continue from the previous one.
- Cloudflare `add()` keeps `INVALID_CONFIGURATION` for fallback or custom origin errors, and no longer reports other HTTP 400 errors as `DOMAIN_CONFLICT` unless Cloudflare describes a conflict.
- Netlify counts a wildcard certificate as covering one DNS label only, so `*.example.com` no longer marks `a.b.example.com` as covered.

#### Records, polling and rate limits

- When a provider returns the same record as both optional and required, the required one is kept.
- AAAA values that spell the same IPv6 address differently now compare as equal.
- `waitUntilActive()` no longer starts another poll after its deadline.
- A rate-limited response (HTTP 429) with a body that is not JSON now rejects with `RATE_LIMITED` and keeps its `Retry-After`, instead of `REQUEST_FAILED`.

#### Domain parsing dependency

Updated tldts from 7.6.4 to 7.6.6.

### Support Railway project tokens

#### Railway project tokens

The Railway adapter takes an optional `tokenType` option. Set `tokenType: "project"` to authenticate with a Railway project token: every request then sends the `Project-Access-Token` header and no `Authorization` header. The default, `"bearer"`, keeps sending `Authorization: Bearer <token>` for account and workspace tokens. Any other value throws `INVALID_CONFIGURATION`. Error redaction now also hides `Project-Access-Token` header values.

### Fix Render wildcard DNS targets

#### Render wildcard DNS targets

The Render adapter now builds the `_acme-challenge` and `_cf-custom-hostname` CNAME targets for wildcard domains from the service's onrender.com subdomain (for example `svelte.verify.renderdns.com`), as Render's docs describe, instead of the service ID. If Render returns a service hostname outside onrender.com, wildcard lookups fail with `REQUEST_FAILED` rather than returning records that cannot work.

### Harden polling, DNS writes, and errors; add a CLI and an operation hook

#### Behavior changes

- `waitUntilActive()` stops as soon as the provider reports `failed` and rejects with `VERIFICATION_FAILED` (status and issues in `details`) instead of polling until `TIMEOUT`. Pass `shouldStop` to also stop on `misconfigured`, or `() => false` for the old behavior.
- `ensureRecords()` and `applyDomainRecords()` re-read the zone after writing, roll back failed replacements, failed whole-zone writes, and failed per-record add-only writes (preserving the original error code such as `REQUEST_FAILED`, `RATE_LIMITED`, or `PROVIDER_UNAVAILABLE` with `details.restored`, `details.replaced`, `details.externalChange` when records outside the SDK's own writes changed concurrently or on whole-zone hosts when an unrequested record appeared at a target key, and `details.unexpected` when unrequested records remain at target keys; on per-record hosts, accepted add-only writes that fail post-write verification throw the verification error without rollback), and on whole-zone hosts restore all dropped pre-write editable records (including pre-existing wanted records) after accepted/committed writes while leaving concurrent foreign additions and pre-commit external deletions untouched (a replaced record missing after a write that failed with no HTTP response is recreated, since that write may have applied; after a definite rejection it is reported with `restored: false` instead of being resurrected) and vetoing automatic retries when external changes occur (whole-zone adapters set `details.committed: true` on write errors that already mutated the remote zone so rollback restores dropped editable records and flags unrequested same-key records in `details.unexpected` with `restored: false`). Cleanly rolled-back add-only failures without external changes remain retryable; rolled-back replacements are not automatically retried. On whole-zone hosts, core post-write verification reports `details.missing` / `details.remaining` / `details.collateralMissing`, and adapters such as Namecheap report dropped unrelated existing records (editable or locked) in `details.collateralMissing` on committed retention failures.
- `createSubdomainClient()` reserves `www`, `api`, `admin`, and `mail` by default. A `reservedLabels` list replaces the defaults; pass `[]` to reserve none or `[...DEFAULT_RESERVED_LABELS, "billing"]` to extend them.
- Every async client method rejects its promise instead of throwing synchronously, including `list()` and `verify()` on unsupported providers and invalid hostnames (the synchronous `SubdomainClient.toHostname()` and `fromHostname()` helpers still throw synchronously).
- A `list()` limit outside 1 to 100 and invalid `waitUntilActive()` options reject with `INVALID_CONFIGURATION` instead of `REQUEST_FAILED`. Creating a client in a browser throws a `DomainSdkError` with `INVALID_CONFIGURATION` instead of a plain `Error`.
- Provider JSON responses are capped at 8 MiB (16 MiB for Porkbun and Spaceship responses), and Namecheap XML responses are capped at 1 MiB, failing with `REQUEST_FAILED` instead of being buffered without limit.

#### Fixes

- `add({ hostname }, { signal })` now honors the signal in the second argument.
- Netlify `add()` and `remove()` run one at a time per provider instance, so concurrent calls no longer overwrite each other's aliases. A queued call whose signal aborts rejects with `ABORTED` at once and never runs.
- Spaceship `listRecords()` starts over when `total` shifts or a record from an earlier page reappears on a later page, and returns a zone spanning more than one page only after two consecutive full reads match, instead of failing or returning a skewed offset snapshot.
- On Namecheap, `ensureRecords()` checks and rolls back against the zone the adapter's write was built from, so records changed elsewhere just before the write are neither restored nor reported as lost. On Porkbun and Spaceship, rollback never deletes a matching record after the host rejected the create with a 4xx or reported it already existed, since another writer added it. Porkbun and Spaceship error answers whose body breaks off keep their status and `Retry-After`.
- `SubdomainClient.list()` returns each domain's hostname in the same lowercase form as `toHostname()`.
- Error redaction hides `AccessKey` (bunny.net), `access_token`, `accessKeyId`, Basic/Digest/Bearer/ApiKey/Token credentials (including quoted, encoded, and trailing parameters), and inline secret values (`password`/`passphrase`/`secret`/`api key`), and a wrapped cause keeps its name, stack frames, `code`, and nested `cause` chain with messages redacted and frozen. `DomainSdkError` locks its own SDK contract fields (`name`, `message`, `code`, `provider`, `statusCode`, `retryable`, `retryAfter`, `details`, `cause`) and deep-freezes `details` while keeping the instance extensible (e.g. `err.digest`), and rollback errors clear `retryable` when `restored === false` or `externalChange === true`.

#### New

- A `domain-sdk` CLI with `add`, `get`, `list`, `verify`, `remove`, and `wait`, configured by `--provider` and the adapters' environment variables, with `--json` output.
- `DnsProviderContext.onWriteBase()` and `onNotCreated()` let custom DNS adapters report the zone a whole-zone write was built from and the records the host definitely did not create.
- `onOperation` on `createDomainClient()` and `createDnsClient()` reports each finished call's operation, provider, duration, attempts, and outcome.
- `SubdomainClient.list()` returns the tenant subdomains on one provider page.
- The DNS record helpers `normalizeZone`, `normalizeRecordName`, `relativeRecordName`, `absoluteRecordName`, `canonicalRecordValue`, `parseCaaValue`, `formatCaaValue`, and `sameRecord` are exported for adapter authors.
- `render({ apexAddress })` overrides the apex A record address, which defaults to `216.24.57.1`.
- Every export has a `default` condition, and `@opencoredev/domain-sdk/package.json` is exported.

### Update tldts to 7.5.4

#### Domain parsing dependency

Updated tldts from 7.4.19 to 7.5.4 for current public suffix data and upstream parsing fixes. One visible change: a name that is itself the parent of a wildcard suffix rule, such as `kawasaki.jp` (the list has `*.kawasaki.jp`), now counts as a public suffix, so it no longer resolves to a registrable domain. Ordinary hostnames such as `www.example.co.uk` or `app.netlify.app` parse the same as before.

### Update tldts to 7.5.5

#### Domain parsing dependency

Updated tldts from 7.5.4 to 7.5.5 for current public suffix data. The update adds private suffix rules, including `fastedge.app`, `gcorecdn.com`, `mailerpage.io`, `subscribepage.io`, `uncld.dev`, `loc.cc` and `*.2na.am`. The Netlify and Bunny adapters use private suffixes when they decide whether a hostname is an apex, so their output changes in two ways for names under these suffixes. A name that is now the registrable domain directly under a new suffix, such as `shop.mailerpage.io` or `shop.www.2na.am`, now counts as an apex and gets the apex record. A name that used to count as an apex but is now a suffix, such as `mailerpage.io`, `fastedge.app`, or `2na.am` (the parent of the `*.2na.am` wildcard rule), now gets the subdomain record instead. Ordinary hostnames such as `www.example.co.uk` or `app.netlify.app` parse the same as before.

### Update tldts to 7.6.4

#### Domain parsing dependency

Updated tldts from 7.5.5 to 7.6.4 for current public suffix data and browser-style host parsing. The SDK uses tldts to infer the DNS zone from record names when `options.zone` is not passed, to split a Namecheap zone into SLD and TLD, and to decide whether a hostname is an apex in the Netlify and Bunny adapters.

- New ICANN suffixes `agric.bw`, `me.bw` and `shop.bw`: a name directly under one, such as `foo.shop.bw`, is now the registrable domain, so it is the inferred zone, a valid Namecheap zone, and an apex for Netlify and Bunny. A suffix itself, such as `shop.bw`, no longer infers a zone, is no longer a valid Namecheap zone, and is no longer an apex.
- New private suffixes, such as `softr.app`, `iptime.org`, `shipstatic.com`, `atoms.world`, `pub.atoms.world` and the `*.host.cloud` wildcard, only change the Netlify and Bunny apex check. A name that becomes the registrable domain directly under one (`shop.softr.app`, `a.pub.atoms.world`, `y.x.host.cloud`) now counts as an apex and gets the apex record. A name that used to count as an apex and is now a suffix (`softr.app`, `atoms.world`, `host.cloud`) now gets the subdomain record.
- Removed private suffixes `diadem.cloud`, `mircloud.host`, `mircloud.us`, `leapcell.app`, `leapcell.dev`, `leapcell.online` and `adimo.co.uk`: these names count as apexes again, and names directly under them, such as `a.leapcell.app`, now get the subdomain record.

Netlify and Bunny still treat the public suffix list as the boundary of a DNS zone. If you run your own DNS zone at a name that the list now calls a suffix, or at a delegated name under a removed suffix, the adapters return a subdomain record there that the zone apex cannot hold.

Zone inference passes raw record names to tldts, which now percent-decodes hosts and reads IP addresses as browsers do. A record name with percent escapes, such as `exa%6dple.com`, used to fail with `INVALID_CONFIGURATION` because no zone could be inferred. Most such names now infer a zone and fail with `INVALID_HOSTNAME` instead; escapes that decode to characters a host cannot contain, such as `%2f`, still fail with `INVALID_CONFIGURATION`. A name whose escapes sit only in labels that also hold a non-ASCII letter can now be accepted: `www.büch%65r.de` infers `xn--bcher-kva.de` and is written as `www.xn--bcher-kva.de`. IP-like names such as `127.1` now fail with `INVALID_CONFIGURATION` instead of `INVALID_HOSTNAME`. Ordinary hostnames such as `www.example.co.uk` or `app.netlify.app` parse the same as before.

### Update domain parsing dependency

#### Domain parsing dependency

Updated tldts from 7.4.8 to 7.4.19 for current public suffix data.

## @opencoredev/domain-sdk@0.3.0

### Add the bunny.net provider

#### bunny.net custom hostnames

Added a `bunny` adapter at `@opencoredev/domain-sdk/bunny` that manages the custom hostnames of one bunny.net CDN pull zone. It returns routing records pointed at the pull zone's own system hostname, supports apex and wildcard hostnames, and exposes `verify()` as a free-certificate request so a domain only reports as active once bunny.net has validated it.

### Retry transient provider failures and stop truncating large responses

#### Retries, polling backoff, and pluggable DNS locks

- Provider responses larger than 16 KB now parse correctly. Previously the body was cut at 16,000 characters before parsing and failed with `REQUEST_FAILED` ("The provider returned malformed JSON").
- `createDomainClient()` and `createDnsClient()` retry rate limits (429) and transient outages (502, 503, 504, and network failures) up to 3 attempts. They wait the provider's `Retry-After` when it sends one, otherwise exponential backoff with full jitter, and never wait longer than `maxDelayMs` at a time. Tune or disable it with `retry: { maxAttempts, baseDelayMs, maxDelayMs }`; `{ maxAttempts: 1 }` turns retries off. A DNS replacement that failed and was rolled back is not retried.
- `waitUntilActive()` backs off between polls: it starts at `intervalMs` (5s), multiplies by `backoffFactor` (1.5) after each poll, and stops growing at `maxIntervalMs` (30s). Pass `backoffFactor: 1` for the old fixed interval and `jitter: true` to spread polls from many workers.
- `createDnsClient({ lock })` accepts a per-zone lock such as Redis or Postgres, so several workers or serverless instances can write to one zone without racing. Without it, the client keeps its in-memory per-zone queue.

### Add a DNS client for writing hosting records into registrar zones

#### DNS client for registrar zones

`createDnsClient()` takes a `DnsProvider` adapter for a registrar or DNS host and writes the records a hosting provider returns. `ensureRecords()` only creates missing records and refuses to overwrite conflicting ones unless you pass `onConflict: "replace"`. `removeRecords()` deletes exact matches only, and `applyDomainRecords()` writes a `Domain`'s required records in one call. `memoryDnsProvider()` in `@opencoredev/domain-sdk/testing` backs tests.

### Add the Namecheap DNS provider

#### Namecheap DNS records

Added a `namecheap` adapter at `@opencoredev/domain-sdk/namecheap` for Namecheap BasicDNS. It supports routing and verification records, reports nameserver delegation, and serializes whole-zone replacements within an instance while preserving unrelated hosts and email settings.

### Add the Porkbun DNS provider

#### Porkbun DNS records

Added a `porkbun` DNS adapter at `@opencoredev/domain-sdk/porkbun` for listing, creating, and deleting individual zone records. It supports A, AAAA, CNAME, ALIAS, TXT, and CAA records, checks nameserver delegation, and works with `createDnsClient().applyDomainRecords()` to apply a hosting provider's routing and verification records.

### Cut provider request waterfalls and drop the last Node built-in import

#### Fewer provider requests

- Cloudflare `get()` and `list()` normalize the custom hostnames returned by the lookup and page requests instead of fetching each hostname again by id.
- Render fetches the service hostname at most once per provider instance and retries it on the next call if the first fetch fails.
- Railway `list()` reads full domain details, including certificate status, from one GraphQL query.
- Vercel `list()` fetches domain configurations five at a time instead of one after another, keeping the original order.

#### Edge runtimes

The Namecheap adapter validates `clientIp` with a built-in IPv4 check instead of `node:net`, so the SDK no longer imports any `node:*` module and loads in Cloudflare Workers, Vercel Edge, Deno, and Bun without Node compatibility flags.

### Add the Spaceship DNS provider

#### Spaceship DNS records

Added a `spaceship` DNS adapter at `@opencoredev/domain-sdk/spaceship` for routing and verification records. It supports paginated listing, targeted saves and deletes, A, AAAA, CNAME, ALIAS, TXT, and CAA writes, managed-record protection, and nameserver delegation reporting through `createDnsClient`.

## @opencoredev/domain-sdk@0.2.0

### Add managed tenant subdomains

#### Managed tenant subdomains

Added `createSubdomainClient` for safely constraining customer-chosen labels to a parent domain owned by the application. It supports per-hostname lifecycle operations, reserved labels, direct-child boundary validation, and one-time wildcard provisioning when the selected provider exposes wildcard domains.

## @opencoredev/domain-sdk@0.1.0

### Initial release

Add a provider-neutral TypeScript SDK for managing custom domains across Vercel, Cloudflare for SaaS, Railway, Render, and Netlify.
