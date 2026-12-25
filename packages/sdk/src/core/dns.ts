import { assertServerEnvironment } from "./client";
import { abortedError, DomainSdkError, normalizeUnknownError, safeInstanceOf } from "./errors";
import { errorForMetrics, hostnameForMetrics, normalizeHostname } from "./hostname";
import { pendingWrites, withRetry } from "./http";
import { getDomain } from "./public-suffix";
import type {
  DnsOperation,
  DnsOperationEvent,
  DnsRecord,
  DnsRecordType,
  Domain,
  DomainLogger,
  OperationOutcome,
  RequestOptions,
  RetryOptions,
} from "./types";

/** A record the SDK can write into a DNS zone. */
export interface DnsRecordInput {
  type: DnsRecordType;
  /** Fully qualified owner name inside the zone, or `@` for the zone apex. */
  name: string;
  /** Presentation-format value. CAA uses `0 issue "letsencrypt.org"`. */
  value: string;
  ttl?: number;
}

/** A record read back from a DNS host. */
export interface ZoneRecord {
  /** The DNS host's record id, when it has one. */
  id?: string;
  /** Record type as reported by the DNS host, including types the SDK never writes. */
  type: string;
  /** Lowercase fully qualified owner name without a trailing dot. */
  name: string;
  value: string;
  ttl?: number;
  priority?: number;
  /** `false` for records the DNS host manages itself, which the SDK never changes. */
  editable: boolean;
}

export interface DnsZone {
  /** Lowercase zone apex, for example `example.com`. */
  name: string;
  provider: string;
  /**
   * Whether the zone's delegated nameservers point at this DNS host. Records written to a
   * zone that is not authoritative are saved but never resolve publicly.
   */
  authoritative: boolean;
  nameservers: string[];
}

export interface DnsProviderCapabilities {
  /** Record types this DNS host accepts from the SDK. */
  recordTypes: readonly DnsRecordType[];
  ttl: { min: number; max: number };
  /**
   * `true` when the host only supports replacing the whole zone, so every write is a
   * read-modify-write that can race with edits made elsewhere.
   */
  wholeZoneWrites: boolean;
  /** Whether `getZone()` can report nameserver delegation. */
  zoneInfo: boolean;
}

export interface DnsProviderContext {
  signal?: AbortSignal;
  logger: DomainLogger;
  /**
   * Whole-zone adapters that read the zone again before writing call this with that read, as
   * `listRecords()` would return it, before sending the write. The DNS client then checks and
   * rolls back against the zone the write was built from, so edits made elsewhere between its
   * own read and the adapter's are neither restored nor reported as lost.
   */
  onWriteBase?(records: readonly ZoneRecord[]): void;
  /**
   * Adapters call this for each requested record the host definitely did not create: one it
   * rejected with a 4xx response, one it reported as already existing, or one never sent after an
   * earlier failure. Rollback then never deletes a matching record, which another writer added.
   */
  onNotCreated?(record: DnsRecordInput): void;
}

export interface DnsProviderZoneInput {
  /** Normalized zone apex. */
  zone: string;
}

export interface DnsProviderCreateInput extends DnsProviderZoneInput {
  /** Normalized records that are not yet present in the zone. */
  records: DnsRecordInput[];
}

export interface DnsProviderDeleteInput extends DnsProviderZoneInput {
  /** Editable records exactly as `listRecords()` returned them. */
  records: ZoneRecord[];
}

/**
 * Adapter for a DNS host such as a registrar. The DNS client owns diffing, conflict
 * detection, and validation; adapters only translate list, create, and delete calls.
 */
export interface DnsProvider {
  readonly id: string;
  readonly capabilities: DnsProviderCapabilities;
  /** Every record in the zone, with names as lowercase FQDNs. */
  listRecords(input: DnsProviderZoneInput, context: DnsProviderContext): Promise<ZoneRecord[]>;
  createRecords(input: DnsProviderCreateInput, context: DnsProviderContext): Promise<void>;
  deleteRecords(input: DnsProviderDeleteInput, context: DnsProviderContext): Promise<void>;
  getZone?(input: DnsProviderZoneInput, context: DnsProviderContext): Promise<DnsZone>;
}

export type DnsConflictPolicy = "error" | "replace";

export interface EnsureRecordsOptions extends RequestOptions {
  /** Zone apex. Defaults to the registrable domain of the first record. */
  zone?: string;
  /**
   * What to do when an editable record already occupies a name the SDK needs, such as an
   * old A record at the apex or a CNAME where an A record is requested. `error` (default)
   * throws `DOMAIN_CONFLICT`; `replace` deletes the conflicting records first.
   */
  onConflict?: DnsConflictPolicy;
}

export interface RemoveRecordsOptions extends RequestOptions {
  zone?: string;
}

export interface ApplyDomainRecordsOptions extends EnsureRecordsOptions {
  /** Also write optional records. Defaults to required records only. */
  includeOptional?: boolean;
}

/** Runs `task` while holding an exclusive lock on `zone`, then releases it. */
export type DnsZoneLock = <T>(zone: string, task: () => Promise<T>) => Promise<T>;

export interface DnsClientOptions {
  provider: DnsProvider;
  logger?: DomainLogger;
  /** Retry rate limits and transient outages. Pass `{ maxAttempts: 1 }` to disable. */
  retry?: RetryOptions;
  /**
   * Serializes writes to one zone. Defaults to an in-memory queue, which only protects
   * writes made by this process. Pass a Redis, Postgres, or similar lock when several
   * workers or serverless instances write to the same zones.
   */
  lock?: DnsZoneLock;
  /**
   * Called once when each operation finishes, with its duration, attempt count, and outcome.
   * Errors thrown by the hook are logged with `logger.warn` and never change the result.
   */
  onOperation?(event: DnsOperationEvent): void;
}

export interface DnsClient {
  readonly provider: string;
  readonly capabilities: DnsProviderCapabilities;
  getZone(zone: string, options?: RequestOptions): Promise<DnsZone>;
  listRecords(zone: string, options?: RequestOptions): Promise<ZoneRecord[]>;
  /** Create any missing records and return the zone records that satisfy the input. */
  ensureRecords(
    records: readonly DnsRecordInput[],
    options?: EnsureRecordsOptions,
  ): Promise<ZoneRecord[]>;
  /** Delete editable records that exactly match the input. Missing records are ignored. */
  removeRecords(records: readonly DnsRecordInput[], options?: RemoveRecordsOptions): Promise<void>;
  /** Write the routing and verification records a hosting provider returned for a domain. */
  applyDomainRecords(domain: Domain, options?: ApplyDomainRecordsOptions): Promise<ZoneRecord[]>;
}

/** Types that may hold only one value per owner name. */
const SINGLETON_TYPES = new Set(["CNAME", "ALIAS", "ANAME"]);
/** Types whose existing values at the same name are replaced rather than added to. */
const ROUTING_TYPES = new Set(["A", "AAAA", "CNAME", "ALIAS", "ANAME"]);
/** Types that publish addresses at a name: A and AAAA directly, ALIAS and ANAME by flattening. */
const ADDRESS_TYPES = new Set(["A", "AAAA"]);
const FLATTENED_TYPES = new Set(["ALIAS", "ANAME"]);
const HOSTNAME_VALUE_TYPES = new Set(["CNAME", "ALIAS", "ANAME", "NS", "MX", "PTR"]);
const RECORD_NAME_LABEL = /^(?:\*|_?[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?|_[a-z0-9_-]{1,62})$/;

function invalidRecord(message: string, details: Record<string, unknown>): never {
  throw new DomainSdkError("INVALID_HOSTNAME", message, { details });
}

function invalidRecordValue(message: string, details: Record<string, unknown>): never {
  throw new DomainSdkError("INVALID_CONFIGURATION", message, { details });
}

/** Convert one internationalized label to its punycode form. */
function asciiLabel(label: string, name: string, zone: string): string {
  if (/[/\\?#@:]/.test(label))
    invalidRecord(`DNS record name ${name} is malformed.`, { name, zone });
  try {
    const ascii = new URL(`http://${label}`).hostname;
    if (!ascii.includes(".")) return ascii;
  } catch {}
  return invalidRecord(`DNS record name ${name} is malformed.`, { name, zone });
}

/** Normalize a zone apex such as `Example.com.` to `example.com`. */
export function normalizeZone(zone: string): string {
  return normalizeHostname(zone);
}

/**
 * Normalize a record owner name to a lowercase FQDN inside `zone`. Accepts `@` for the apex,
 * underscore labels such as `_vercel`, and a leading `*` label.
 */
export function normalizeRecordName(name: string, zone: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .split(".")
    .map((label) => (/[^\p{ASCII}]/u.test(label) ? asciiLabel(label, name, zone) : label))
    .join(".");
  if (!clean || clean === "@") return zone;
  if (clean !== zone && !clean.endsWith(`.${zone}`))
    invalidRecord(`DNS record ${name} is outside the ${zone} zone.`, { name, zone });
  const labels = clean.split(".");
  labels.forEach((label, index) => {
    if (!RECORD_NAME_LABEL.test(label) || (label === "*" && index !== 0))
      invalidRecord(`DNS record name ${name} is malformed.`, { name, zone });
  });
  if (clean.length > 253) invalidRecord(`DNS record name ${name} is too long.`, { name, zone });
  return clean;
}

/** Convert an FQDN inside `zone` to the zone-relative form, with `@` for the apex. */
export function relativeRecordName(name: string, zone: string): string {
  return name === zone ? "@" : name.slice(0, -(zone.length + 1));
}

const normalizeOwnerName = (name: string): string => {
  const clean = name.trim().toLowerCase();
  return clean.endsWith(".") ? clean.slice(0, -1) : clean;
};

/** Convert a zone-relative name (`@`, empty, or `www`) or an FQDN to a lowercase FQDN. */
export function absoluteRecordName(name: string, zone: string): string {
  const clean = normalizeOwnerName(name);
  if (!clean || clean === "@" || clean === zone) return zone;
  return clean.endsWith(`.${zone}`) ? clean : `${clean}.${zone}`;
}

/** Split a presentation-format CAA value into its parts. */
export function parseCaaValue(value: string): { flag: number; tag: string; value: string } {
  const match = /^\s*(\d{1,3})\s+([a-z0-9]+)\s+(?:"((?:[^"\\]|\\.)*)"|([^"\s]+))\s*$/i.exec(value);
  const flag = Number(match?.[1]);
  if (!match || flag > 255)
    invalidRecordValue(`CAA value ${value} must look like 0 issue "letsencrypt.org".`, { value });
  return { flag, tag: match[2]!.toLowerCase(), value: match[3] ?? match[4]! };
}

/** Format CAA parts as a presentation-format value. */
export function formatCaaValue(flag: number, tag: string, value: string): string {
  return `${flag} ${tag.toLowerCase()} "${value}"`;
}

/** Canonical form of a record value for comparison. */
export function canonicalRecordValue(type: string, value: string): string {
  const upper = type.toUpperCase();
  // TXT values are raw text on every supported host; quotes and spacing are part of the data.
  if (upper === "TXT") return value;
  const trimmed = value.trim();
  if (upper === "AAAA" && /^[\da-f:.]+$/i.test(trimmed)) {
    try {
      // The URL parser serializes IPv6 hosts in compressed form, enclosed in brackets.
      return new URL(`http://[${trimmed}]/`).hostname.slice(1, -1);
    } catch {
      // Preserve the text comparison for malformed provider values.
    }
  }
  if (upper === "CAA") {
    const caa = parseCaaValue(trimmed);
    return formatCaaValue(caa.flag, caa.tag, caa.value);
  }
  if (HOSTNAME_VALUE_TYPES.has(upper)) return trimmed.toLowerCase().replace(/\.$/, "");
  return trimmed.toLowerCase();
}

type RecordData = Pick<ZoneRecord, "type" | "name" | "value">;

/** Whether two records describe the same DNS data, ignoring TTL. */
function sameData(existing: RecordData, wanted: RecordData): boolean {
  if (existing.type !== wanted.type && existing.type.toUpperCase() !== wanted.type.toUpperCase())
    return false;
  if (
    existing.name !== wanted.name &&
    normalizeOwnerName(existing.name) !== normalizeOwnerName(wanted.name)
  )
    return false;
  try {
    return (
      canonicalRecordValue(existing.type, existing.value) ===
      canonicalRecordValue(wanted.type, wanted.value)
    );
  } catch {
    return existing.value.trim().toLowerCase() === wanted.value.trim().toLowerCase();
  }
}

/** Whether a zone record and an input record describe the same DNS data, ignoring TTL. */
export function sameRecord(
  existing: Pick<ZoneRecord, "type" | "name" | "value">,
  wanted: Pick<DnsRecordInput, "type" | "name" | "value">,
): boolean {
  return sameData(existing, wanted);
}

/** Records with the same DNS data always share this key. */
const recordKey = (record: Pick<ZoneRecord, "type" | "name">): string =>
  `${normalizeOwnerName(record.name)}\0${record.type.toUpperCase()}`;

/** Matches records one for one. Grouped by key, so a large zone is not scanned for each record. */
class RecordPool {
  readonly #groups = new Map<string, ZoneRecord[]>();

  constructor(records: readonly ZoneRecord[]) {
    for (const record of records) {
      const key = recordKey(record);
      const group = this.#groups.get(key);
      if (group) group.push(record);
      else this.#groups.set(key, [record]);
    }
  }

  /** Remove and return the first record with the same DNS data as `wanted` that `matches`. */
  take(wanted: ZoneRecord, matches?: (item: ZoneRecord) => boolean): ZoneRecord | undefined {
    const group = this.#groups.get(recordKey(wanted));
    const index = group?.findIndex(
      (item) => sameData(item, wanted) && (matches === undefined || matches(item)),
    );
    return index === undefined || index < 0 ? undefined : group?.splice(index, 1)[0];
  }
}

/** Whether a flattened route and direct addresses would both answer for one name. */
function mixedRouting(a: string, b: string): boolean {
  return (
    (ADDRESS_TYPES.has(a) && FLATTENED_TYPES.has(b)) ||
    (FLATTENED_TYPES.has(a) && ADDRESS_TYPES.has(b))
  );
}

/** Whether two requested records can never coexist, such as a CNAME beside any other type. */
function incompatible(a: DnsRecordInput, b: DnsRecordInput): boolean {
  if (normalizeOwnerName(a.name) !== normalizeOwnerName(b.name) || sameRecord(a, b)) return false;
  if (a.type === "CNAME" || b.type === "CNAME") return true;
  if (mixedRouting(a.type, b.type)) return true;
  return SINGLETON_TYPES.has(a.type) && SINGLETON_TYPES.has(b.type);
}

function conflictsWith(existing: ZoneRecord, wanted: DnsRecordInput): boolean {
  if (
    normalizeOwnerName(existing.name) !== normalizeOwnerName(wanted.name) ||
    sameRecord(existing, wanted)
  )
    return false;
  const type = existing.type.toUpperCase();
  if (type === "CNAME" || wanted.type === "CNAME") return true;
  if (type === wanted.type) return ROUTING_TYPES.has(type);
  if (mixedRouting(type, wanted.type)) return true;
  return SINGLETON_TYPES.has(type) && SINGLETON_TYPES.has(wanted.type);
}

/** Create a client that writes the records hosting providers return into a DNS host's zone. */
export function createDnsClient(options: DnsClientOptions): DnsClient {
  assertServerEnvironment();
  if (!options?.provider)
    throw new DomainSdkError("INVALID_CONFIGURATION", "A DNS provider is required.");
  const { provider } = options;
  const logger = options.logger ?? {};
  const safeLog = (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => {
    try {
      logger[level]?.(message, meta);
    } catch {
      // Logger failures must never turn committed DNS operations into errors.
    }
  };
  const safeLogger = {
    debug: (message: string, meta?: Record<string, unknown>) => safeLog("debug", message, meta),
    info: (message: string, meta?: Record<string, unknown>) => safeLog("info", message, meta),
    warn: (message: string, meta?: Record<string, unknown>) => safeLog("warn", message, meta),
    error: (message: string, meta?: Record<string, unknown>) => safeLog("error", message, meta),
  };
  const context = (signal?: AbortSignal): DnsProviderContext => ({ signal, logger: safeLogger });
  const queues = new Map<string, Promise<unknown>>();

  /** Run read-then-write operations on one zone one at a time, so each sees the last write. */
  const memoryLock: DnsZoneLock = <T>(zone: string, operation: () => Promise<T>): Promise<T> => {
    const pending = (queues.get(zone) ?? Promise.resolve()).catch(() => {}).then(operation);
    queues.set(zone, pending);
    void pending
      .catch(() => {})
      .finally(() => {
        if (queues.get(zone) === pending) queues.delete(zone);
      });
    return pending;
  };
  const acquire = options.lock ?? memoryLock;
  const lock = <T>(zone: string, signal: AbortSignal | undefined, task: () => Promise<T>) => {
    if (!signal) return acquire(zone, task);
    if (signal.aborted) return Promise.reject(abortedError(provider.id, signal.reason));

    // Cancel only the caller's wait. Keep its place in the queue until the previous
    // writer finishes, and let a task that has started finish any rollback under lock.
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortedError(provider.id, signal.reason));
      const stopWaiting = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      const run = async () =>
        acquire(zone, async () => {
          stopWaiting();
          if (signal.aborted) throw abortedError(provider.id, signal.reason);
          return task();
        });
      run().then(resolve, reject).finally(stopWaiting);
    });
  };

  const report = (event: DnsOperationEvent) => {
    const logHookFailure = () =>
      safeLog("warn", "DNS onOperation hook threw.", {
        provider: provider.id,
        operation: event.operation,
      });
    try {
      const result: unknown = options.onOperation?.(event);
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        void Promise.resolve(result).catch(logHookFailure);
      }
    } catch {
      logHookFailure();
    }
  };

  const run = async <T>(
    name: DnsOperation,
    zone: string,
    operation: (context: DnsProviderContext) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    safeLog("debug", "DNS operation started.", { provider: provider.id, operation: name, zone });
    const started = performance.now();
    let ctx: DnsProviderContext;
    let attempts = 0;
    const finish = (outcome: OperationOutcome) =>
      report({
        operation: name,
        provider: provider.id,
        zone,
        durationMs: performance.now() - started,
        attempts,
        ...outcome,
      });
    try {
      const result = await withRetry(
        () => {
          attempts += 1;
          ctx = context(signal);
          return operation(ctx);
        },
        {
          retry: options.retry,
          signal,
          // A failed replacement was already rolled back; the caller decides whether to try again.
          // An add-only write that rolled back cleanly with nothing replaced and no external deletion is safe to retry.
          shouldRetry: (error) => {
            const details = error.details;
            // Namecheap and Porkbun also report explicit rate limits inside successful HTTP
            // responses. A rate limit on Namecheap's read after setHosts is marked committed.
            if (
              pendingWrites.has(ctx) &&
              (error.code !== "RATE_LIMITED" || details?.committed === true)
            )
              return false;
            if (details === undefined || !Object.hasOwn(details, "restored")) return true;
            const restored = details.restored;
            if (restored === undefined) return true;
            const externalChange = Object.hasOwn(details, "externalChange")
              ? details.externalChange
              : undefined;
            const replaced = Object.hasOwn(details, "replaced") ? details.replaced : undefined;
            return (
              restored === true &&
              externalChange !== true &&
              Array.isArray(replaced) &&
              replaced.length === 0
            );
          },
          onRetry: (error, attempt, delayMs) =>
            safeLog("warn", "DNS operation will be retried.", {
              provider: provider.id,
              operation: name,
              zone,
              code: error.code,
              attempt,
              delayMs,
            }),
        },
      );
      safeLog("info", "DNS operation completed.", { provider: provider.id, operation: name, zone });
      finish({ outcome: "success" });
      return result;
    } catch (error) {
      const normalized = normalizeUnknownError(error, provider.id);
      safeLog("error", "DNS operation failed.", {
        provider: provider.id,
        operation: name,
        zone,
        code: normalized.code,
        retryable: normalized.retryable,
      });
      finish({ outcome: "failure", error: errorForMetrics(normalized) });
      throw normalized;
    }
  };

  const resolveZone = (records: readonly DnsRecordInput[], zone: string | undefined): string => {
    if (zone) return normalizeZone(zone);
    const first = records[0]?.name.trim().replace(/^\*\./, "");
    const inferred = first ? getDomain(first, { allowPrivateDomains: false }) : null;
    if (!inferred)
      throw new DomainSdkError(
        "INVALID_CONFIGURATION",
        "Pass options.zone; it could not be inferred from the records.",
        { provider: provider.id },
      );
    return normalizeZone(inferred);
  };

  /** Validate records for writing, or with `forRemoval` only well enough to match them. */
  const normalizeRecords = (
    records: readonly DnsRecordInput[],
    zone: string,
    forRemoval = false,
  ) => {
    const normalized: DnsRecordInput[] = [];
    for (const record of records) {
      const type = record.type.toUpperCase() as DnsRecordType;
      if (!forRemoval && !provider.capabilities.recordTypes.includes(type))
        throw new DomainSdkError(
          "UNSUPPORTED_OPERATION",
          `${provider.id} does not support ${type} records.`,
          { provider: provider.id, details: { type } },
        );
      const { min, max } = provider.capabilities.ttl;
      if (
        !forRemoval &&
        record.ttl !== undefined &&
        (!Number.isInteger(record.ttl) || record.ttl < min || record.ttl > max)
      )
        throw new DomainSdkError(
          "INVALID_CONFIGURATION",
          `${provider.id} requires a TTL between ${min} and ${max} seconds.`,
          { provider: provider.id, details: { ttl: record.ttl } },
        );
      if (!record.value?.trim())
        throw new DomainSdkError("INVALID_CONFIGURATION", "DNS records require a value.", {
          provider: provider.id,
        });
      const next: DnsRecordInput = {
        type,
        name: normalizeRecordName(record.name, zone),
        value:
          type === "CAA"
            ? canonicalRecordValue(type, record.value)
            : type === "TXT"
              ? record.value
              : record.value.trim(),
        ttl: record.ttl,
      };
      if (!normalized.some((existing) => sameRecord(existing, next))) normalized.push(next);
    }
    return normalized;
  };

  function failEarly(name: DnsOperation, zone: string, error: unknown): never {
    const normalized = normalizeUnknownError(error, provider.id);
    report({
      operation: name,
      provider: provider.id,
      zone: normalized.code === "INVALID_HOSTNAME" ? "" : (hostnameForMetrics(zone) ?? ""),
      durationMs: 0,
      attempts: 0,
      outcome: "failure",
      error: errorForMetrics(normalized),
    });
    throw normalized;
  }

  const ensure = async (
    records: readonly DnsRecordInput[],
    optional: readonly DnsRecordInput[],
    options: EnsureRecordsOptions,
  ): Promise<ZoneRecord[]> => {
    const rawOnConflict = Object.hasOwn(options, "onConflict")
      ? (options.onConflict ?? "error")
      : "error";
    if (rawOnConflict !== "error" && rawOnConflict !== "replace") {
      failEarly(
        "ensureRecords",
        options.zone ?? "",
        new DomainSdkError("INVALID_CONFIGURATION", 'onConflict must be "error" or "replace".', {
          provider: provider.id,
        }),
      );
    }
    if (!records.length && !optional.length) {
      report({
        operation: "ensureRecords",
        provider: provider.id,
        zone: hostnameForMetrics(options.zone) ?? "",
        durationMs: 0,
        attempts: 0,
        outcome: "success",
      });
      return [];
    }
    let zone: string;
    try {
      zone = resolveZone(records.length ? records : optional, options.zone);
    } catch (error) {
      failEarly("ensureRecords", options.zone ?? "", error);
    }
    return run(
      "ensureRecords",
      zone,
      (ctx) =>
        lock(zone, ctx.signal, async () => {
          const wanted = normalizeRecords(records, zone);
          // Reject a self-contradicting request before anything in the zone is touched.
          for (const [index, record] of wanted.entries()) {
            const clash = wanted.slice(index + 1).find((other) => incompatible(record, other));
            if (clash)
              throw new DomainSdkError(
                "INVALID_CONFIGURATION",
                `${record.type} and ${clash.type} records cannot share the name ${record.name}.`,
                { provider: provider.id, details: { name: record.name } },
              );
          }
          const alternatives = normalizeRecords(optional, zone);
          if (!wanted.length && !alternatives.length) return [];
          // Adapters fill these in during the writes below; see DnsProviderContext.
          let writeBase: ZoneRecord[] | undefined;
          const notCreated: DnsRecordInput[] = [];
          ctx.onWriteBase = (records) => {
            writeBase = Array.from(records, (record) => ({ ...record }));
          };
          ctx.onNotCreated = ({ type, name, value, ttl }) => {
            notCreated.push({ type, name, value, ttl });
          };
          const existing = await provider.listRecords({ zone }, ctx);
          // Each attempt acquires the lock afresh, so its own detached copy is the only safe baseline.
          const snapshot = existing.map((record) => ({ ...record }));
          // Optional records are often alternatives. Prefer ones already in the zone, then keep only
          // those that fit the records chosen so far.
          const present = (record: DnsRecordInput) =>
            snapshot.some((item) => sameRecord(item, record));
          for (const record of [
            ...alternatives.filter(present),
            ...alternatives.filter((record) => !present(record)),
          ])
            if (!wanted.some((other) => sameRecord(other, record) || incompatible(other, record)))
              wanted.push(record);
          // Only a record at a requested name can satisfy or clash with the request.
          const names = new Set(wanted.map((record) => normalizeOwnerName(record.name)));
          const atWantedName = (item: ZoneRecord) => names.has(normalizeOwnerName(item.name));
          const isWanted = (item: ZoneRecord) =>
            atWantedName(item) && wanted.some((record) => sameRecord(item, record));
          const isConflict = (item: ZoneRecord) =>
            atWantedName(item) &&
            !isWanted(item) &&
            wanted.some((record) => conflictsWith(item, record));
          const missing = wanted.filter(
            (record) => !snapshot.some((item) => sameRecord(item, record)),
          );
          // Records that are already part of the requested set are never conflicts. Every requested
          // record is checked, so a stale address beside a requested one is still reported.
          // Keep original `existing` entries for provider.deleteRecords (adapters like Spaceship
          // track provider-issued record identities), while rollback compares detached `snapshot` entries.
          const conflicts = existing.filter(isConflict);
          const snapshotConflicts = snapshot.filter(isConflict);
          const preExistingWanted = snapshot.filter(isWanted);
          // The zone a whole-zone write was built from: the adapter's own latest read, reusing the
          // first read's entries where they match, plus the conflicts the SDK itself removed.
          const baseline = (): ZoneRecord[] => {
            const base = writeBase;
            if (!provider.capabilities.wholeZoneWrites || !base) return snapshot;
            const pool = new RecordPool(snapshot);
            const merged = base.map(
              (record) =>
                pool.take(
                  record,
                  (item) => item.editable === record.editable && item.ttl === record.ttl,
                ) ?? record,
            );
            for (const conflict of snapshotConflicts)
              if (!merged.includes(conflict)) merged.push(conflict);
            return merged;
          };
          // Records another writer changed between the SDK's read and the adapter's.
          const baseDrift = () => {
            const base = new Set(baseline());
            const read = new Set(snapshot);
            return (
              [...base].some((record) => !read.has(record)) ||
              snapshot.some((record) => !base.has(record))
            );
          };
          const restoreExtras = () => ({ notCreated, baseDrift: baseDrift() });
          const verifyAfterWrite = (after: ZoneRecord[]): DomainSdkError | undefined => {
            const dropped = wanted.filter(
              (record) => !after.some((item) => sameRecord(item, record)),
            );
            const remaining = after.filter(isConflict);
            const expectedKept = provider.capabilities.wholeZoneWrites
              ? baseline().filter((item) => !isWanted(item) && !isConflict(item))
              : [];
            const pool = expectedKept.length ? new RecordPool(after) : undefined;
            const collateral = expectedKept.filter((record) => !pool?.take(record));
            if (!dropped.length && !remaining.length && !collateral.length) return undefined;
            const parts: string[] = [];
            if (dropped.length) parts.push(`${dropped.length} DNS record(s) are missing`);
            if (remaining.length) parts.push(`${remaining.length} conflicting record(s) remain`);
            if (collateral.length)
              parts.push(`${collateral.length} unrelated existing record(s) disappeared`);
            const summary = `${parts.join(" and ")} in ${zone}`;
            return new DomainSdkError(
              "REQUEST_FAILED",
              `${provider.id} accepted the write but ${summary}. Re-read the zone before retrying.`,
              {
                provider: provider.id,
                details: {
                  ...(dropped.length
                    ? { missing: dropped.map(({ type, name, value }) => ({ type, name, value })) }
                    : {}),
                  ...(remaining.length
                    ? {
                        remaining: remaining.map(({ type, name, value }) => ({
                          type,
                          name,
                          value,
                        })),
                      }
                    : {}),
                  ...(collateral.length
                    ? {
                        collateralMissing: collateral.map(({ type, name, value }) => ({
                          type,
                          name,
                          value,
                        })),
                      }
                    : {}),
                },
              },
            );
          };

          const committedWrite = (err: unknown): boolean =>
            safeInstanceOf(err, DomainSdkError) &&
            err.details !== undefined &&
            Object.hasOwn(err.details, "committed") &&
            err.details.committed === true;

          if (conflicts.length) {
            // A record the provider cannot create again could not be restored if the replacement
            // failed, so it blocks replacement just like a record the host manages.
            const locked = conflicts.filter(
              (item) =>
                !item.editable ||
                !provider.capabilities.recordTypes.includes(
                  item.type.toUpperCase() as DnsRecordType,
                ),
            );
            if (locked.length || rawOnConflict === "error")
              throw new DomainSdkError(
                "DOMAIN_CONFLICT",
                `Existing DNS records in ${zone} conflict with the records being written.`,
                {
                  provider: provider.id,
                  details: {
                    conflicts: conflicts.map(({ type, name, value, editable }) => ({
                      type,
                      name,
                      value,
                      editable,
                    })),
                  },
                },
              );
            let creating = false;
            let writeCommitted = false;
            let after: ZoneRecord[];
            try {
              await provider.deleteRecords({ zone, records: conflicts }, ctx);
              writeCommitted = true;
              creating = true;
              if (missing.length) await provider.createRecords({ zone, records: missing }, ctx);
              after = await provider.listRecords({ zone }, ctx);
            } catch (error) {
              // Nothing was created when the delete failed, so leave every requested record alone.
              return restore(
                zone,
                snapshotConflicts,
                creating ? missing : [],
                error,
                baseline(),
                preExistingWanted,
                writeCommitted || committedWrite(error),
                restoreExtras(),
              );
            }
            const verificationError = verifyAfterWrite(after);
            if (verificationError)
              return restore(
                zone,
                snapshotConflicts,
                missing,
                verificationError,
                baseline(),
                preExistingWanted,
                true,
                restoreExtras(),
              );
            return after.filter(isWanted);
          }

          if (!missing.length) return snapshot.filter(isWanted);
          let writeCommitted = false;
          let after: ZoneRecord[];
          try {
            await provider.createRecords({ zone, records: missing }, ctx);
            writeCommitted = true;
            // A DNS host can accept a write and still drop, rewrite, or leave a conflict, so check the result.
            after = await provider.listRecords({ zone }, ctx);
          } catch (error) {
            // Verification can fail inside the adapter or here. Only an acknowledged add
            // can leave the uncertain-write guard and rely on the clean rollback checks.
            writeCommitted ||= committedWrite(error);
            if (writeCommitted) pendingWrites.delete(ctx);
            return restore(
              zone,
              [],
              missing,
              error,
              baseline(),
              preExistingWanted,
              writeCommitted,
              restoreExtras(),
            );
          }
          const verificationError = verifyAfterWrite(after);
          if (verificationError) {
            if (provider.capabilities.wholeZoneWrites)
              return restore(
                zone,
                [],
                missing,
                verificationError,
                baseline(),
                preExistingWanted,
                true,
                restoreExtras(),
              );
            throw verificationError;
          }
          return after.filter(isWanted);
        }),
      options.signal,
    );
  };

  /**
   * Roll back a failed replacement, then report the original failure. Deletes and creates may
   * have partly succeeded (or a provider may have rewritten a value or dropped another editable
   * record), so the zone is compared against the pre-write editable snapshot, cleaned up,
   * restored, and verified with a re-read.
   */
  const restore = async (
    zone: string,
    replaced: ZoneRecord[],
    requested: DnsRecordInput[],
    error: unknown,
    before: ZoneRecord[],
    preExistingWanted: ZoneRecord[] = [],
    afterAcceptedWrite = false,
    extras: { notCreated?: readonly DnsRecordInput[]; baseDrift?: boolean } = {},
  ): Promise<never> => {
    const cause = normalizeUnknownError(error, provider.id);
    // Roll back even when the caller's signal aborted the replacement.
    const ctx: DnsProviderContext = { logger: safeLogger };
    const asInput = ({ type, name, value, ttl }: ZoneRecord): DnsRecordInput => ({
      type: type.toUpperCase() as DnsRecordType,
      name: normalizeOwnerName(name),
      value,
      ttl,
    });
    const replacedSet = new Set(replaced);
    const preWantedSet = new Set(preExistingWanted);
    const requestedKeys = new Set(requested.map(recordKey));
    // A whole-zone write that failed without any HTTP response (a dropped connection, a timeout)
    // may still have applied, so the records it was replacing are recreated if they are gone.
    // After a definite rejection a missing record was deleted elsewhere and is left alone.
    const writeMayHaveApplied = afterAcceptedWrite || cause.statusCode === undefined;
    const beforeEditable = provider.capabilities.wholeZoneWrites
      ? afterAcceptedWrite
        ? before.filter((record) => record.editable)
        : writeMayHaveApplied
          ? before.filter((record) => record.editable && replacedSet.has(record))
          : []
      : before.filter((record) => record.editable && replacedSet.has(record));
    const beforeLocked = provider.capabilities.wholeZoneWrites
      ? before.filter((record) => !record.editable && !preWantedSet.has(record))
      : [];
    const ownedKeys = new Set([
      ...requestedKeys,
      ...replaced.map(recordKey),
      ...preExistingWanted.map(recordKey),
    ]);
    const isOwned = (record: ZoneRecord) => ownedKeys.has(recordKey(record));
    const touchedBystanders = provider.capabilities.wholeZoneWrites
      ? []
      : before.filter(
          (record) =>
            record.editable &&
            !replacedSet.has(record) &&
            !preWantedSet.has(record) &&
            requestedKeys.has(recordKey(record)),
        );
    const beforeForUnexpected = provider.capabilities.wholeZoneWrites
      ? before
      : before.filter((record) => requestedKeys.has(recordKey(record)));
    // Only a record whose value the SDK itself requested is safe to delete. A whole-zone host
    // that accepted the write but dropped it leaves another writer's record at the same key,
    // which is indistinguishable from a host rewrite of our value.
    // A record the adapter reported it did not create was added by another writer.
    const notCreated = extras.notCreated ?? [];
    const isNotCreated = (record: ZoneRecord) =>
      notCreated.some((input) => sameRecord(record, input));
    const deletableUnexpectedCandidates = (records: ZoneRecord[]) =>
      requested.length
        ? records.filter(
            (record) =>
              record.editable &&
              !isNotCreated(record) &&
              requested.some((wanted) => sameRecord(record, wanted)),
          )
        : [];
    const sameKeyUnexpectedCandidates = (records: ZoneRecord[]) =>
      provider.capabilities.wholeZoneWrites
        ? records.filter(isOwned)
        : requested.length
          ? records.filter((record) => requestedKeys.has(recordKey(record)))
          : [];
    const subtract = (expected: ZoneRecord[], actual: ZoneRecord[], exactTtlOnly = false) => {
      if (!expected.length) return expected;
      const pool = new RecordPool(actual);
      let pending = expected;
      for (const exact of exactTtlOnly ? [true] : [true, false])
        pending = pending.filter(
          (record) =>
            !pool.take(
              record,
              (item) => !exact || record.ttl === undefined || item.ttl === record.ttl,
            ),
        );
      return pending;
    };
    let restored = false;
    let externalChange = extras.baseDrift === true;
    const withoutForeign = (records: ZoneRecord[]) => {
      const own = records.filter((record) => !isNotCreated(record));
      if (own.length !== records.length) externalChange = true;
      return own;
    };
    let remainingUnexpected: ZoneRecord[] = [];
    let foreignSameKey: ZoneRecord[] = [];
    try {
      const current = await provider.listRecords({ zone }, ctx);
      externalChange ||=
        (!afterAcceptedWrite || !provider.capabilities.wholeZoneWrites) &&
        subtract(preExistingWanted, current).length > 0;
      const unexpected = subtract(deletableUnexpectedCandidates(current), beforeForUnexpected);
      const isRequested = (record: ZoneRecord) =>
        requested.some((wanted) => sameRecord(record, wanted));
      if (provider.capabilities.wholeZoneWrites) {
        // A new same-key record with a value the SDK never requested is either the host's rewrite
        // of our value or another writer's record. The zone cannot tell them apart, so keep it
        // and report the concurrent change instead of risking deleting foreign data.
        foreignSameKey = subtract(
          current.filter((record) => isOwned(record) && !isRequested(record)),
          before,
        );
        const initialForeignAdded = subtract(
          current.filter((record) => !isOwned(record)),
          before,
        );
        if (foreignSameKey.length || initialForeignAdded.length) externalChange = true;
      } else if (requested.length) {
        foreignSameKey = subtract(
          current.filter((record) => requestedKeys.has(recordKey(record)) && !isRequested(record)),
          beforeForUnexpected,
        );
        if (foreignSameKey.length) externalChange = true;
      }
      if (unexpected.length) await provider.deleteRecords({ zone, records: unexpected }, ctx);
      // Match one for one, exact TTL matches first, so every pre-write editable record that
      // disappeared is restored with its own TTL. Ids are not used because whole-zone hosts reissue them.
      const gone = subtract(beforeEditable, current).map(asInput);
      const records = gone.filter((record) =>
        provider.capabilities.recordTypes.includes(record.type),
      );
      if (records.length) await provider.createRecords({ zone, records }, ctx);
      if (records.length === gone.length) {
        const verified = await provider.listRecords({ zone }, ctx);
        const stillGone = subtract(beforeEditable, verified, true);
        const bystandersLost = subtract(touchedBystanders, verified);
        const lockedLost = subtract(beforeLocked, verified).length > 0;
        const preWantedLost = subtract(preExistingWanted, verified).length > 0;
        const foreignAdded = provider.capabilities.wholeZoneWrites
          ? subtract(
              verified.filter((record) => !isOwned(record)),
              before,
            )
          : [];
        const unrelatedRemoved =
          provider.capabilities.wholeZoneWrites && !afterAcceptedWrite
            ? subtract(
                before.filter((record) => record.editable && !preWantedSet.has(record)),
                verified,
              )
            : [];
        const replacedLost =
          provider.capabilities.wholeZoneWrites && !afterAcceptedWrite && replaced.length > 0
            ? subtract(replaced, verified).length > 0
            : false;
        externalChange ||=
          ((!afterAcceptedWrite || !provider.capabilities.wholeZoneWrites) && preWantedLost) ||
          (!afterAcceptedWrite && lockedLost) ||
          foreignAdded.length > 0 ||
          unrelatedRemoved.length > 0;
        // A kept unrequested same-key record means rollback is incomplete when the write was
        // accepted or committed (it may be the host's rewrite of our value). When the write threw
        // before committing, the record is purely another writer's and our own writes are clean.
        remainingUnexpected = withoutForeign(
          subtract(
            subtract(sameKeyUnexpectedCandidates(verified), beforeForUnexpected),
            afterAcceptedWrite ? [] : foreignSameKey,
          ),
        );
        restored =
          stillGone.length === 0 &&
          bystandersLost.length === 0 &&
          !lockedLost &&
          !replacedLost &&
          remainingUnexpected.length === 0 &&
          (!provider.capabilities.wholeZoneWrites || !preWantedLost);
      } else {
        const afterPartial = await provider.listRecords({ zone }, ctx);
        const partialForeignAdded = provider.capabilities.wholeZoneWrites
          ? subtract(
              afterPartial.filter((record) => !isOwned(record)),
              before,
            )
          : [];
        if (partialForeignAdded.length > 0) externalChange = true;
        remainingUnexpected = withoutForeign(
          subtract(
            subtract(sameKeyUnexpectedCandidates(afterPartial), beforeForUnexpected),
            afterAcceptedWrite ? [] : foreignSameKey,
          ),
        );
      }
    } catch {
      restored = false;
      try {
        const afterFailure = await provider.listRecords({ zone }, ctx);
        const lockedLost = subtract(beforeLocked, afterFailure).length > 0;
        const preWantedLost = subtract(preExistingWanted, afterFailure).length > 0;
        if (
          ((!afterAcceptedWrite || !provider.capabilities.wholeZoneWrites) && preWantedLost) ||
          (!afterAcceptedWrite && lockedLost)
        ) {
          externalChange = true;
        }
        const isRequested = (record: ZoneRecord) =>
          requested.some((wanted) => sameRecord(record, wanted));
        if (provider.capabilities.wholeZoneWrites) {
          const failureForeignAdded = subtract(
            afterFailure.filter((record) => !isOwned(record)),
            before,
          );
          const failureForeignSameKey = subtract(
            afterFailure.filter((record) => isOwned(record) && !isRequested(record)),
            before,
          );
          const failureLockedOwnedAdded = subtract(
            afterFailure.filter((record) => isOwned(record) && !record.editable),
            before,
          );
          const failureUnrelatedRemoved = !afterAcceptedWrite
            ? subtract(
                before.filter((record) => record.editable && !preWantedSet.has(record)),
                afterFailure,
              )
            : [];
          if (
            failureForeignAdded.length > 0 ||
            failureForeignSameKey.length > 0 ||
            failureLockedOwnedAdded.length > 0 ||
            failureUnrelatedRemoved.length > 0
          ) {
            externalChange = true;
          }
        } else if (requested.length) {
          const failureForeignSameKey = subtract(
            afterFailure.filter(
              (record) => requestedKeys.has(recordKey(record)) && !isRequested(record),
            ),
            beforeForUnexpected,
          );
          const failureLockedOwnedAdded = subtract(
            afterFailure.filter(
              (record) => requestedKeys.has(recordKey(record)) && !record.editable,
            ),
            beforeForUnexpected,
          );
          if (failureForeignSameKey.length > 0 || failureLockedOwnedAdded.length > 0) {
            externalChange = true;
          }
        }
        remainingUnexpected = withoutForeign(
          subtract(
            subtract(sameKeyUnexpectedCandidates(afterFailure), beforeForUnexpected),
            afterAcceptedWrite ? [] : foreignSameKey,
          ),
        );
      } catch {
        // Best-effort post-failure classification; keep whatever externalChange was already observed.
      }
    }
    // Rollback fields go first: error details keep only their first 50 keys, and `run` decides
    // whether to retry from `restored`, `replaced`, and `externalChange`.
    const rollbackKeys = new Set(["restored", "replaced", "externalChange", "unexpected"]);
    const baseCauseDetails: Record<string, unknown> = {};
    if (cause.details) {
      for (const [key, value] of Object.entries(cause.details)) {
        if (rollbackKeys.has(key)) continue;
        baseCauseDetails[key] = value;
      }
    }

    throw new DomainSdkError(
      cause.code,
      restored
        ? externalChange
          ? `${cause.message} The zone was rolled back, but records outside the SDK's own writes changed concurrently.`
          : `${cause.message} The zone was rolled back to its previous records.`
        : `${cause.message} The zone could not be fully rolled back.`,
      {
        provider: provider.id,
        statusCode: cause.statusCode,
        retryable: restored && !externalChange ? cause.retryable : false,
        retryAfter: cause.retryAfter,
        cause,
        details: {
          restored,
          replaced: replaced.map(({ type, name, value }) => ({ type, name, value })),
          ...(externalChange ? { externalChange: true } : {}),
          ...(remainingUnexpected.length ? { unexpected: remainingUnexpected.map(asInput) } : {}),
          ...baseCauseDetails,
        },
      },
    );
  };

  const ensureRecords: DnsClient["ensureRecords"] = (records, options = {}) =>
    ensure(records, [], options);

  return {
    provider: provider.id,
    capabilities: provider.capabilities,
    async getZone(zone, request) {
      if (!provider.getZone || !provider.capabilities.zoneInfo)
        failEarly(
          "getZone",
          zone,
          new DomainSdkError(
            "UNSUPPORTED_OPERATION",
            `${provider.id} does not report zone delegation.`,
            { provider: provider.id },
          ),
        );
      const getZone = provider.getZone.bind(provider);
      let normalized: string;
      try {
        normalized = normalizeZone(zone);
      } catch (error) {
        failEarly("getZone", zone, error);
      }
      return run(
        "getZone",
        normalized,
        (ctx) => getZone({ zone: normalized }, ctx),
        request?.signal,
      );
    },
    async listRecords(zone, request) {
      let normalized: string;
      try {
        normalized = normalizeZone(zone);
      } catch (error) {
        failEarly("listRecords", zone, error);
      }
      return run(
        "listRecords",
        normalized,
        (ctx) => provider.listRecords({ zone: normalized }, ctx),
        request?.signal,
      );
    },
    ensureRecords,
    async removeRecords(records, remove = {}) {
      if (!records.length) {
        report({
          operation: "removeRecords",
          provider: provider.id,
          zone: hostnameForMetrics(remove.zone) ?? "",
          durationMs: 0,
          attempts: 0,
          outcome: "success",
        });
        return;
      }
      let zone: string;
      try {
        zone = resolveZone(records, remove.zone);
      } catch (error) {
        failEarly("removeRecords", remove.zone ?? "", error);
      }
      return run(
        "removeRecords",
        zone,
        (ctx) =>
          lock(zone, ctx.signal, async () => {
            const wanted = normalizeRecords(records, zone, true);
            if (!wanted.length) return;
            const existing = await provider.listRecords({ zone }, ctx);
            const matches = existing.filter(
              (item) => item.editable && wanted.some((record) => sameRecord(item, record)),
            );
            if (matches.length) await provider.deleteRecords({ zone, records: matches }, ctx);
          }),
        remove.signal,
      );
    },
    async applyDomainRecords(domain, apply = {}) {
      const all = [...domain.records, ...domain.verification.records];
      const input = ({ type, name, value, ttl }: DnsRecord) => ({ type, name, value, ttl });
      const required = all.filter((record) => record.required).map(input);
      const optional = apply.includeOptional
        ? all.filter((record) => !record.required).map(input)
        : [];
      return ensure(required, optional, apply);
    },
  };
}
