---
subject: Protect operation metrics, cancel queued DNS writes and avoid duplicate provider reads
packages:
  "@opencoredev/domain-sdk":
    type: patch
---

## Operation metrics and DNS cancellation

Rejected hostnames and zones no longer appear in operation events. DNS writes canceled while waiting for a zone lock reject with `ABORTED` before the active writer finishes. An active write still holds the lock through rollback.

## Write retries and redirects

The SDK no longer automatically retries a write when the provider may have applied it. Check the domain or DNS records at the provider before retrying. An acknowledged DNS addition can still retry after a transient verification failure if the SDK confirms a clean rollback.

Provider requests now reject HTTP redirects so credentials stay with the original endpoint.

## Provider reads

Railway reuses complete domain matches during add, get, refresh and polling. Cloudflare reuses complete matches during add and same-zone conflict recovery. Bunny skips a second pull-zone read when verification requires no write.
