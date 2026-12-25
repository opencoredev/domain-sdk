import { abortedError, DomainSdkError } from "../../core/errors";
import {
  httpError,
  isAbortError,
  providerFetch,
  readJson,
  requireString,
  type Fetch,
} from "../../core/http";
import { getDomain } from "../../core/public-suffix";
import type {
  DomainProvider,
  ProviderContext,
  ProviderDomainInput,
  ProviderListInput,
} from "../../core/provider";
import type { DnsRecord, Domain, DomainPage } from "../../core/types";

export interface NetlifyOptions {
  accessToken: string;
  siteId: string;
  fetch?: Fetch;
}

export interface NetlifyProvider extends DomainProvider {
  readonly id: "netlify";
}

interface NetlifySite {
  id?: string;
  name?: string;
  custom_domain?: string | null;
  domain_aliases?: string[];
  url?: string;
  updated_at?: string;
}

interface NetlifyCertificate {
  state?: string;
  domains?: string[];
  created_at?: string;
  updated_at?: string;
  expires_at?: string;
}

interface NetlifyState {
  site: NetlifySite;
  certificate?: NetlifyCertificate;
}

function normalizeCertificateDomain(value: string): string {
  const lower = value.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

function matchesCertificateDomain(certificateDomain: string, hostname: string): boolean {
  const rawCert = certificateDomain.toLowerCase();
  if (rawCert === "*." || rawCert === "*") return false;
  const normalizedHostname = normalizeCertificateDomain(hostname);
  const normalizedCertificate = normalizeCertificateDomain(rawCert);
  if (!normalizedHostname || !normalizedCertificate) return false;
  if (normalizedCertificate === normalizedHostname) return true;
  if (!normalizedCertificate.startsWith("*.")) return false;
  const base = normalizedCertificate.slice(2);
  if (
    !base ||
    !base.includes(".") ||
    base.startsWith(".") ||
    base.endsWith(".") ||
    base.includes("..") ||
    base.includes("*")
  )
    return false;
  const suffix = `.${base}`;
  if (!normalizedHostname.endsWith(suffix)) return false;
  const label = normalizedHostname.slice(0, normalizedHostname.length - suffix.length);
  return label.length > 0 && !label.includes(".");
}

export function netlify(options: NetlifyOptions): NetlifyProvider {
  const accessToken = requireString(options.accessToken, "accessToken", "netlify");
  const siteId = requireString(options.siteId, "siteId", "netlify");
  const doFetch = options.fetch ?? globalThis.fetch;
  if (!doFetch)
    throw new DomainSdkError("INVALID_CONFIGURATION", "netlify requires a fetch implementation.", {
      provider: "netlify",
    });

  const request = async <T>(
    path: string,
    context: ProviderContext,
    init?: RequestInit,
    notFoundOkay = false,
  ): Promise<T | undefined> => {
    let response: Response;
    try {
      response = await providerFetch(doFetch, `https://api.netlify.com/api/v1${path}`, {
        ...init,
        context,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          ...init?.headers,
        },
      });
    } catch (error) {
      if (context.signal?.aborted || isAbortError(error))
        throw new DomainSdkError("ABORTED", "The Netlify request was cancelled.", {
          provider: "netlify",
          cause: error,
        });
      throw new DomainSdkError("PROVIDER_UNAVAILABLE", "Could not reach Netlify.", {
        provider: "netlify",
        retryable: true,
        cause: error,
      });
    }

    const body = await readJson(response, undefined, "netlify", context.signal);
    if (!response.ok) {
      if (notFoundOkay && response.status === 404) return undefined;
      throw httpError("netlify", response, body, "Netlify rejected the request.");
    }
    return body as T;
  };

  const sitePath = `/sites/${encodeURIComponent(siteId)}`;

  const getState = async (context: ProviderContext): Promise<NetlifyState> => {
    const [site, certificate] = await Promise.all([
      request<NetlifySite>(sitePath, context),
      request<NetlifyCertificate>(`${sitePath}/ssl`, context, undefined, true),
    ]);
    if (
      !site?.id ||
      !site.name ||
      !Array.isArray(site.domain_aliases) ||
      site.domain_aliases.some((alias) => typeof alias !== "string")
    )
      throw new DomainSdkError("REQUEST_FAILED", "Netlify returned an invalid site response.", {
        provider: "netlify",
      });
    if (
      certificate &&
      (typeof certificate.state !== "string" ||
        !Array.isArray(certificate.domains) ||
        certificate.domains.some((domain) => typeof domain !== "string"))
    )
      throw new DomainSdkError("REQUEST_FAILED", "Netlify returned an invalid TLS response.", {
        provider: "netlify",
      });
    return { site, certificate };
  };

  const hasAlias = (site: NetlifySite, hostname: string) =>
    site.domain_aliases?.some((alias) => alias.toLowerCase() === hostname) === true;

  const normalize = (hostname: string, state: NetlifyState): Domain => {
    const siteHostname = (() => {
      try {
        return state.site.url ? new URL(state.site.url).hostname : `${state.site.name}.netlify.app`;
      } catch {
        return `${state.site.name}.netlify.app`;
      }
    })();
    const apex = getDomain(hostname, { allowPrivateDomains: true }) === hostname;
    const covered =
      state.certificate?.domains?.some((domain) => matchesCertificateDomain(domain, hostname)) ===
      true;
    const certificateState = state.certificate?.state?.toLowerCase();
    const certificateActive =
      covered && ["issued", "active", "ready"].includes(certificateState ?? "");
    const certificateFailed = covered && ["failed", "error"].includes(certificateState ?? "");
    const recordStatus: DnsRecord["status"] = certificateActive ? "valid" : "pending";
    const records: DnsRecord[] = [
      apex
        ? {
            type: "ALIAS",
            name: hostname,
            value: "apex-loadbalancer.netlify.com",
            purpose: "routing",
            required: true,
            status: recordStatus,
            description:
              "Preferred for DNS providers with ALIAS, ANAME, or CNAME-flattening support. Otherwise use an A record to 75.2.60.5.",
          }
        : {
            type: "CNAME",
            name: hostname,
            value: siteHostname,
            purpose: "routing",
            required: true,
            status: recordStatus,
          },
    ];

    return {
      id: `${siteId}:${hostname}`,
      hostname,
      provider: "netlify",
      status: certificateFailed ? "failed" : certificateActive ? "active" : "pending_dns",
      records,
      verification: {
        status: certificateActive ? "verified" : certificateFailed ? "failed" : "pending",
        records: [],
        message: certificateActive
          ? "Netlify includes this alias in the site's active TLS certificate."
          : "Netlify does not expose separate DNS verification state for each domain alias.",
      },
      certificate: {
        status: certificateActive ? "active" : certificateFailed ? "failed" : "pending",
        issuedAt:
          certificateActive && state.certificate?.created_at
            ? new Date(state.certificate.created_at)
            : undefined,
        expiresAt:
          certificateActive && state.certificate?.expires_at
            ? new Date(state.certificate.expires_at)
            : undefined,
      },
      issues: certificateFailed
        ? [
            {
              code: "CERTIFICATE_FAILED",
              message: "Netlify reports a failed TLS certificate for this domain alias.",
              retryable: true,
            },
          ]
        : [],
      updatedAt: state.site.updated_at ? new Date(state.site.updated_at) : undefined,
    };
  };

  const get = async ({ hostname }: ProviderDomainInput, context: ProviderContext) => {
    const state = await getState(context);
    if (!hasAlias(state.site, hostname))
      throw new DomainSdkError(
        "DOMAIN_NOT_FOUND",
        `${hostname} is not a domain alias on this Netlify site.`,
        { provider: "netlify" },
      );
    return normalize(hostname, state);
  };

  const updateAliases = async (
    aliases: string[],
    context: ProviderContext,
  ): Promise<NetlifySite> => {
    const updated = await request<NetlifySite>(sitePath, context, {
      method: "PATCH",
      body: JSON.stringify({ domain_aliases: aliases }),
    });
    if (!updated?.id || !Array.isArray(updated.domain_aliases))
      throw new DomainSdkError("REQUEST_FAILED", "Netlify returned an invalid site update.", {
        provider: "netlify",
      });
    return updated;
  };

  // Netlify stores aliases as one array that add and remove read, change, and PATCH back whole.
  // Run those read-modify-writes one at a time so concurrent calls on this instance do not
  // overwrite each other's aliases.
  // A caller that aborts while waiting is released at once and its task is skipped; the
  // mutation already running is left to finish.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortedError("netlify", signal.reason));
    const run = queue
      .catch(() => {})
      .then(() => {
        if (signal?.aborted) throw abortedError("netlify", signal.reason);
        return task();
      });
    queue = run.then(
      () => {},
      () => {},
    );
    if (!signal) return run;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortedError("netlify", signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };

  return {
    id: "netlify",
    capabilities: {
      list: true,
      explicitVerification: false,
      managedCertificates: true,
      apexDomains: true,
      wildcardDomains: false,
    },
    add({ hostname }, context) {
      return serialize(async () => {
        const state = await getState(context);
        if (hasAlias(state.site, hostname)) return normalize(hostname, state);
        const aliases = [...(state.site.domain_aliases ?? []), hostname];
        return normalize(hostname, { ...state, site: await updateAliases(aliases, context) });
      }, context.signal);
    },
    get,
    async list(input: ProviderListInput, context: ProviderContext): Promise<DomainPage> {
      if (input.cursor !== undefined && !/^\d+$/.test(input.cursor))
        throw new DomainSdkError("REQUEST_FAILED", "Invalid Netlify list cursor.", {
          provider: "netlify",
        });
      const offset = input.cursor !== undefined ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new DomainSdkError("REQUEST_FAILED", "Invalid Netlify list cursor.", {
          provider: "netlify",
        });
      const state = await getState(context);
      const aliases = state.site.domain_aliases ?? [];
      const page = aliases.slice(offset, offset + input.limit);
      const next = offset + page.length;
      return {
        domains: page.map((hostname) => normalize(hostname.toLowerCase(), state)),
        nextCursor: next < aliases.length ? String(next) : undefined,
      };
    },
    remove({ hostname }, context) {
      return serialize(async () => {
        const state = await getState(context);
        if (!hasAlias(state.site, hostname)) return;
        await updateAliases(
          (state.site.domain_aliases ?? []).filter((alias) => alias.toLowerCase() !== hostname),
          context,
        );
      }, context.signal);
    },
  };
}
