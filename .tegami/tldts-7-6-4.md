---
subject: Update tldts to 7.6.4
packages:
  "@opencoredev/domain-sdk":
    type: patch
---

## Domain parsing dependency

Updated tldts from 7.5.5 to 7.6.4 for current public suffix data and browser-style host parsing. The SDK uses tldts to infer the DNS zone from record names when `options.zone` is not passed, to split a Namecheap zone into SLD and TLD, and to decide whether a hostname is an apex in the Netlify and Bunny adapters.

- New ICANN suffixes `agric.bw`, `me.bw` and `shop.bw`: a name directly under one, such as `foo.shop.bw`, is now the registrable domain, so it is the inferred zone, a valid Namecheap zone, and an apex for Netlify and Bunny. A suffix itself, such as `shop.bw`, no longer infers a zone, is no longer a valid Namecheap zone, and is no longer an apex.
- New private suffixes, such as `softr.app`, `iptime.org`, `shipstatic.com`, `atoms.world`, `pub.atoms.world` and the `*.host.cloud` wildcard, only change the Netlify and Bunny apex check. A name that becomes the registrable domain directly under one (`shop.softr.app`, `a.pub.atoms.world`, `y.x.host.cloud`) now counts as an apex and gets the apex record. A name that used to count as an apex and is now a suffix (`softr.app`, `atoms.world`, `host.cloud`) now gets the subdomain record.
- Removed private suffixes `diadem.cloud`, `mircloud.host`, `mircloud.us`, `leapcell.app`, `leapcell.dev`, `leapcell.online` and `adimo.co.uk`: these names count as apexes again, and names directly under them, such as `a.leapcell.app`, now get the subdomain record.

Netlify and Bunny still treat the public suffix list as the boundary of a DNS zone. If you run your own DNS zone at a name that the list now calls a suffix, or at a delegated name under a removed suffix, the adapters return a subdomain record there that the zone apex cannot hold.

Zone inference passes raw record names to tldts, which now percent-decodes hosts and reads IP addresses as browsers do. A record name with percent escapes, such as `exa%6dple.com`, used to fail with `INVALID_CONFIGURATION` because no zone could be inferred. It now infers a zone and fails with `INVALID_HOSTNAME`, except when its only other unusual characters are non-ASCII letters: `www.büch%65r.de` now infers `xn--bcher-kva.de` and is written as `www.xn--bcher-kva.de`. IP-like names such as `127.1` now fail with `INVALID_CONFIGURATION` instead of `INVALID_HOSTNAME`. Ordinary hostnames such as `www.example.co.uk` or `app.netlify.app` parse the same as before.
