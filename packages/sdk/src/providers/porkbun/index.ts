import {
  absoluteRecordName,
  formatCaaValue,
  parseCaaValue,
  relativeRecordName,
  type DnsProvider,
  type DnsProviderContext,
  type ZoneRecord,
} from "../../core/dns";
import { DomainSdkError, safeInstanceOf, type DomainSdkErrorCode } from "../../core/errors";
import {
  httpError,
  isAbortError,
  isResponseTooLarge,
  providerFetch,
  readJson,
  rejectedByHost,
  requireString,
  type Fetch,
} from "../../core/http";

export interface PorkbunOptions {
  apiKey: string;
  secretApiKey: string;
  baseUrl?: string;
  fetch?: Fetch;
  ttl?: number;
}

interface PorkbunResponse {
  status: string;
  /** Set locally when Porkbun reported the record already exists, so this call created nothing. */
  duplicate?: boolean;
  message?: string;
  code?: string;
  records?: PorkbunRecord[];
  ns?: string[];
}

interface PorkbunRecord {
  id: string | number;
  name: string;
  type: string;
  content: string;
  ttl: string | number;
  prio?: string | number | null;
}

/** Porkbun returns a whole zone in one response, so allow more than the 8 MiB default. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const normalizeNameserver = (name: string) => name.toLowerCase().replace(/\.$/, "");
const isPorkbunNameserver = (name: string) => normalizeNameserver(name).endsWith(".porkbun.com");

export function porkbun(options: PorkbunOptions): DnsProvider {
  const apiKey = requireString(options.apiKey, "apiKey", "porkbun");
  const secretApiKey = requireString(options.secretApiKey, "secretApiKey", "porkbun");
  const ttl = options.ttl ?? 600;
  if (!Number.isInteger(ttl) || ttl < 600 || ttl > 86400)
    throw new DomainSdkError(
      "INVALID_CONFIGURATION",
      "porkbun requires a default TTL between 600 and 86400 seconds.",
      { provider: "porkbun" },
    );
  const baseUrl = (options.baseUrl ?? "https://api.porkbun.com/api/json/v3").replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;
  if (!doFetch)
    throw new DomainSdkError("INVALID_CONFIGURATION", "porkbun requires a fetch implementation.", {
      provider: "porkbun",
    });

  const malformedResponse = () =>
    new DomainSdkError("REQUEST_FAILED", "porkbun returned an invalid response.", {
      provider: "porkbun",
    });

  // Errors built from a readable Porkbun error reply, which means the request applied nothing.
  const errorReplies = new WeakSet<DomainSdkError>();

  const request = async (
    path: string,
    context: DnsProviderContext,
    fields: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<PorkbunResponse> => {
    let response: Response;
    try {
      response = await providerFetch(doFetch, `${baseUrl}${path}`, {
        method: "POST",
        context,
        write: path.startsWith("/dns/create/") || path.startsWith("/dns/delete/"),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: JSON.stringify({ ...fields, apikey: apiKey, secretapikey: secretApiKey }),
      });
    } catch (error) {
      if (context.signal?.aborted || isAbortError(error))
        throw new DomainSdkError("ABORTED", "The porkbun request was cancelled.", {
          provider: "porkbun",
        });
      throw new DomainSdkError("PROVIDER_UNAVAILABLE", "Could not reach porkbun.", {
        provider: "porkbun",
        retryable: true,
      });
    }

    let body: PorkbunResponse | undefined;
    try {
      body = (await readJson(response, MAX_RESPONSE_BYTES, "porkbun", context.signal)) as
        | PorkbunResponse
        | undefined;
    } catch (error) {
      if (isResponseTooLarge(error)) throw error;
      if (context.signal?.aborted || isAbortError(error))
        throw new DomainSdkError("ABORTED", "The porkbun request was cancelled.", {
          provider: "porkbun",
        });
      // An error answer whose body broke off still carries its status and Retry-After.
      if (
        error instanceof DomainSdkError &&
        (error.code === "ABORTED" || (error.code === "PROVIDER_UNAVAILABLE" && response.ok))
      )
        throw error;
      if (!response.ok)
        throw httpError("porkbun", response, undefined, "porkbun rejected the request.");
      throw malformedResponse();
    }
    if (!response.ok || body?.status === "ERROR") {
      if (idempotencyKey && response.status === 400 && body?.code === "DUPLICATE_RECORD")
        return { status: "SUCCESS", duplicate: true };
      const failure = httpError("porkbun", response, undefined, "porkbun rejected the request.");
      const reason = `${body?.code ?? ""} ${body?.message ?? ""}`.toLowerCase();
      let code: DomainSdkErrorCode = failure.code;
      if (response.status !== 429 && response.status < 500) {
        if (/not opted in|api access|permission|forbidden|access.denied/.test(reason)) {
          code = "PERMISSION_DENIED";
        } else if (
          /invalid.*key|key.*invalid|authentication|unauthorized|invalid.credentials/.test(reason)
        )
          code = "AUTHENTICATION_FAILED";
        else if (/domain.*(not found|does not exist)|domain_not_found/.test(reason))
          code = "DOMAIN_NOT_FOUND";
        else if (/invalid.(configuration|parameter|record)|validation/.test(reason))
          code = "INVALID_CONFIGURATION";
        else if (/rate.limit/.test(reason)) code = "RATE_LIMITED";
      }
      const message =
        code === "PERMISSION_DENIED"
          ? "Enable API Access for this domain in Porkbun's dashboard and check key permissions."
          : "porkbun rejected the request.";
      const rejection = new DomainSdkError(code, message, {
        provider: "porkbun",
        statusCode: response.status,
        retryable: failure.retryable || code === "RATE_LIMITED",
        retryAfter: failure.retryAfter,
      });
      // rejectedByHost already covers 4xx. A redirect says nothing about the write.
      if (response.ok) errorReplies.add(rejection);
      throw rejection;
    }
    if (body?.status !== "SUCCESS") throw malformedResponse();
    return body;
  };

  return {
    id: "porkbun",
    capabilities: {
      recordTypes: ["A", "AAAA", "CNAME", "ALIAS", "TXT", "CAA"],
      ttl: { min: 600, max: 86400 },
      wholeZoneWrites: false,
      zoneInfo: true,
    },
    async listRecords({ zone }, context): Promise<ZoneRecord[]> {
      const body = await request(`/dns/retrieve/${encodeURIComponent(zone)}`, context);
      if (!Array.isArray(body.records)) throw malformedResponse();
      return body.records.map((record) => {
        if (
          !record ||
          (typeof record.id !== "string" && typeof record.id !== "number") ||
          typeof record.name !== "string" ||
          typeof record.type !== "string" ||
          typeof record.content !== "string" ||
          !Number.isFinite(Number(record.ttl))
        )
          throw malformedResponse();
        const name = absoluteRecordName(record.name, zone);
        const type = record.type.toUpperCase();
        let value = record.content;
        if (type === "CAA") {
          try {
            const caa = parseCaaValue(value);
            value = formatCaaValue(caa.flag, caa.tag, caa.value);
          } catch {}
        }
        return {
          id: String(record.id),
          name,
          type,
          value,
          ttl: Number(record.ttl),
          priority: record.prio == null || record.prio === "" ? undefined : Number(record.prio),
          editable: !(type === "NS" && name === zone && isPorkbunNameserver(value)),
        };
      });
    },
    async createRecords({ zone, records }, context) {
      for (const [index, record] of records.entries()) {
        const relativeName = relativeRecordName(record.name, zone);
        try {
          const result = await request(
            `/dns/create/${encodeURIComponent(zone)}`,
            context,
            {
              name: relativeName === "@" ? "" : relativeName,
              type: record.type,
              content: record.value,
              ttl: record.ttl ?? ttl,
            },
            crypto.randomUUID(),
          );
          // Another writer's identical record already existed; this call created nothing.
          if (result.duplicate) context.onNotCreated?.(record);
        } catch (error) {
          // After a 4xx, or a 200 whose readable body says ERROR, Porkbun created nothing for this
          // record, and later records were never sent. A failure with no answer, a 5xx, or a
          // reply that could not be read may still have created it.
          const rejected =
            rejectedByHost(error) ||
            (safeInstanceOf(error, DomainSdkError) && errorReplies.has(error));
          for (const skipped of records.slice(rejected ? index : index + 1))
            context.onNotCreated?.(skipped);
          throw error;
        }
      }
    },
    async deleteRecords({ zone, records }, context) {
      for (const record of records) {
        const id = requireString(record.id, "a record id for deletion", "porkbun");
        if (id === "." || id === "..") {
          throw new DomainSdkError("REQUEST_FAILED", "Invalid Porkbun record id.", {
            provider: "porkbun",
          });
        }
      }
      for (const record of records)
        await request(
          `/dns/delete/${encodeURIComponent(zone)}/${encodeURIComponent(record.id!)}`,
          context,
        );
    },
    async getZone({ zone }, context) {
      const body = await request(`/domain/getNs/${encodeURIComponent(zone)}`, context);
      if (!Array.isArray(body.ns) || body.ns.some((name) => typeof name !== "string"))
        throw malformedResponse();
      const nameservers = body.ns.map(normalizeNameserver);
      return {
        name: zone,
        provider: "porkbun",
        authoritative: nameservers.length > 0 && nameservers.every(isPorkbunNameserver),
        nameservers,
      };
    },
  };
}
