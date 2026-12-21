/**
 * SSRF address guard (§4.3).
 *
 * Sentinel fetches URLs chosen by users. Every address a probe is about to
 * connect to — a literal IP in the URL, or each address a hostname resolves
 * to, on every redirect hop — passes through `AddressGuard.check` first.
 *
 * The guard validates resolved IPs, never hostnames: a hostname is only a
 * name for an address, and the address is what the socket reaches.
 */
import { BlockList, isIP } from "node:net";

export interface BlockedRange {
  readonly cidr: string;
  readonly reason: string;
}

/** Blocked unconditionally unless explicitly allow-listed. */
export const BLOCKED_IPV4_RANGES: readonly BlockedRange[] = [
  { cidr: "0.0.0.0/8", reason: "'this network'" },
  { cidr: "10.0.0.0/8", reason: "private network" },
  { cidr: "100.64.0.0/10", reason: "carrier-grade NAT" },
  { cidr: "127.0.0.0/8", reason: "loopback" },
  { cidr: "169.254.0.0/16", reason: "link-local (includes cloud metadata 169.254.169.254)" },
  { cidr: "172.16.0.0/12", reason: "private network" },
  { cidr: "192.0.0.0/24", reason: "IETF protocol assignments" },
  { cidr: "192.0.2.0/24", reason: "documentation" },
  { cidr: "192.168.0.0/16", reason: "private network" },
  { cidr: "198.18.0.0/15", reason: "benchmarking" },
  { cidr: "198.51.100.0/24", reason: "documentation" },
  { cidr: "203.0.113.0/24", reason: "documentation" },
  { cidr: "224.0.0.0/4", reason: "multicast" },
  { cidr: "240.0.0.0/4", reason: "reserved (includes broadcast)" },
];

/**
 * IPv4-mapped addresses (::ffff:0:0/96) are not listed: they are unwrapped
 * and judged by their embedded IPv4 address instead, so ::ffff:127.0.0.1 is
 * blocked as loopback while ::ffff:8.8.8.8 is allowed.
 */
export const BLOCKED_IPV6_RANGES: readonly BlockedRange[] = [
  { cidr: "::/96", reason: "unspecified, loopback or IPv4-compatible" },
  { cidr: "64:ff9b::/96", reason: "NAT64 (can translate to private IPv4)" },
  { cidr: "64:ff9b:1::/48", reason: "local-use NAT64" },
  { cidr: "100::/64", reason: "discard-only" },
  { cidr: "2001::/32", reason: "Teredo tunnelling" },
  { cidr: "2001:2::/48", reason: "benchmarking" },
  { cidr: "2001:10::/28", reason: "ORCHID" },
  { cidr: "2001:db8::/32", reason: "documentation" },
  { cidr: "2002::/16", reason: "6to4 (can embed private IPv4)" },
  { cidr: "fc00::/7", reason: "unique local (private)" },
  { cidr: "fe80::/10", reason: "link-local" },
  { cidr: "fec0::/10", reason: "site-local (deprecated)" },
  { cidr: "ff00::/8", reason: "multicast" },
];

export const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);

export type AddressVerdict =
  | { readonly allowed: true; readonly address: string }
  | { readonly allowed: false; readonly address: string; readonly reason: string };

export interface ParsedCidr {
  readonly address: string;
  readonly prefix: number;
  readonly family: "ipv4" | "ipv6";
}

export function parseCidr(cidr: string): ParsedCidr {
  const slash = cidr.lastIndexOf("/");
  const address = slash === -1 ? cidr : cidr.slice(0, slash);
  const version = isIP(address);
  if (version === 0) throw new RangeError(`Invalid CIDR "${cidr}": not an IP address`);
  const max = version === 4 ? 32 : 128;
  const prefixText = slash === -1 ? String(max) : cidr.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) throw new RangeError(`Invalid CIDR "${cidr}": bad prefix`);
  const prefix = Number.parseInt(prefixText, 10);
  if (prefix > max) throw new RangeError(`Invalid CIDR "${cidr}": prefix exceeds /${max}`);
  return { address, prefix, family: version === 4 ? "ipv4" : "ipv6" };
}

/** Expands any valid IPv6 text form (including "::" and an embedded dotted quad) to 8 groups. */
export function expandIPv6(address: string): number[] {
  let text = address.toLowerCase();
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted?.[1] !== undefined) {
    const octets = dotted[1].split(".").map((part) => Number.parseInt(part, 10));
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const parse = (part: string) =>
    part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return tail === undefined ? left : [...left, ...zeros, ...right];
}

/** If `address` is IPv4-mapped IPv6 (::ffff:a.b.c.d), returns the IPv4 address. */
export function unwrapIPv4Mapped(address: string): string | null {
  const groups = expandIPv6(address);
  const isMapped =
    groups.length === 8 && groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (!isMapped) return null;
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

function buildList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const parsed = parseCidr(cidr);
    list.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }
  return list;
}

export interface AddressGuardOptions {
  /**
   * CIDRs exempt from blocking. Empty in production. Exists so local
   * development and end-to-end tests can probe a target on a private
   * Docker network; it must never be set from user input.
   */
  readonly allowCidrs?: readonly string[];
}

export class AddressGuard {
  private readonly allowList: BlockList;
  private readonly blocked: readonly { readonly list: BlockList; readonly range: BlockedRange }[];

  constructor(options: AddressGuardOptions = {}) {
    this.allowList = buildList(options.allowCidrs ?? []);
    this.blocked = [...BLOCKED_IPV4_RANGES, ...BLOCKED_IPV6_RANGES].map((range) => ({
      range,
      list: buildList([range.cidr]),
    }));
  }

  /** Judges a single IP address. Anything that is not a valid IP is blocked. */
  check(rawAddress: string): AddressVerdict {
    // Strip an IPv6 zone id ("fe80::1%eth0") and URL brackets ("[::1]").
    const address = rawAddress.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    const version = isIP(address);
    if (version === 0) {
      return { allowed: false, address: rawAddress, reason: "not an IP address" };
    }

    const mapped = version === 6 ? unwrapIPv4Mapped(address) : null;
    const effective = mapped ?? address;
    const family = mapped !== null || version === 4 ? "ipv4" : "ipv6";

    if (this.allowList.check(effective, family)) {
      return { allowed: true, address: effective };
    }
    for (const { list, range } of this.blocked) {
      if (list.check(effective, family)) {
        return {
          allowed: false,
          address: effective,
          reason: `${effective} is in ${range.cidr} (${range.reason})`,
        };
      }
    }
    return { allowed: true, address: effective };
  }

  /**
   * Judges a URL before any network activity: scheme, and the host if it is
   * a literal IP. Hostnames are judged later, after resolution.
   */
  checkUrl(url: URL): AddressVerdict | null {
    if (!ALLOWED_SCHEMES.has(url.protocol)) {
      return {
        allowed: false,
        address: url.hostname,
        reason: `scheme "${url.protocol}" is not allowed; only http: and https:`,
      };
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return isIP(host) === 0 ? null : this.check(host);
  }
}
