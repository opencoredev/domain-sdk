---
subject: Speed up DNS writes on large zones and most cold starts
packages:
  "@opencoredev/domain-sdk":
    type: patch
---

## DNS writes on large zones

DNS calls spend less CPU time on zones with hundreds of records. On a 500-record Namecheap zone, adding records is about three times faster, and replacing or removing them is about twice as fast. Porkbun and Spaceship improve less. Requests, results and errors stay the same.

## Cold starts

The public suffix list now loads on the first lookup that needs it instead of on every import. An app that never looks up a suffix, such as one that uses the Vercel or Cloudflare adapter, starts about 3 ms sooner. An app whose first call needs the list, such as one that uses the Netlify or Namecheap adapter, takes about 1 ms longer to finish that call.
