# 6. Guard resolved addresses, not hostnames

**Status:** accepted

## Context

Sentinel fetches URLs that users type in. Without a guard it is a tool for
reaching the private network it runs in, including the cloud metadata service at
`169.254.169.254`.

## Decision

Check the IP address, after DNS, against a list of private and reserved ranges
([`address-guard.ts`](../../packages/probe/src/address-guard.ts)). Then connect
to that same address, and repeat the check on every redirect. The notifier's
webhooks go through the same guard.

## Rejected

- **Blocking hostnames.** Anyone can point a public name at `127.0.0.1`.
- **Checking once, then letting the HTTP client connect.** The client resolves
  the name again, and a hostile DNS server can answer differently the second
  time.
- **Relying on network rules alone.** Useful as well, but it depends on where
  Sentinel happens to be hosted.

## Consequences

- Sentinel cannot monitor private services. That is intended.
- Local development needs an exemption, `PROBE_ALLOW_CIDRS`. Sentinel refuses to
  start in production if it is set.
