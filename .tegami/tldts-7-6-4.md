---
subject: Update tldts to 7.6.4
packages:
  "@opencoredev/domain-sdk":
    type: patch
---

## Domain parsing dependency

Updated tldts from 7.5.5 to 7.6.4 for current public suffix data. The SDK uses it to infer the DNS zone from record names, to split a Namecheap zone into SLD and TLD, and to decide whether a hostname is an apex in the Netlify and Bunny adapters.

- New ICANN suffixes `agric.bw`, `me.bw` and `shop.bw`: a name directly under one, such as `foo.shop.bw`, is now the registrable domain, so it is the inferred zone, a valid Namecheap zone, and an apex for Netlify and Bunny. `shop.bw` itself is now a suffix, so it is no longer an inferred zone, a valid Namecheap zone, or an apex.
- New private suffixes, such as `softr.app`, `iptime.org`, `shipstatic.com`, `atoms.world`, `pub.atoms.world` and the `*.host.cloud` wildcard, only change the Netlify and Bunny apex check. A name that becomes the registrable domain directly under one (`shop.softr.app`, `y.x.host.cloud`) now counts as an apex and gets the apex record. A name that becomes a suffix (`softr.app`, `x.host.cloud`) now gets the subdomain record.
- Removed private suffixes `diadem.cloud`, `mircloud.host`, `mircloud.us`, `leapcell.app`, `leapcell.dev`, `leapcell.online` and `adimo.co.uk`: these names are ordinary registrable domains again and count as apexes, and names under them, such as `a.leapcell.app`, now get the subdomain record.

tldts 7.6 also parses URL-like input closer to browsers (percent-decoded hosts, IP address forms). The SDK normalizes hostnames before it calls tldts, so this does not change results for hostnames it accepts. Ordinary hostnames such as `www.example.co.uk` or `app.netlify.app` parse the same as before.
