import { describe, expect, it } from "vitest";
import {
  AddressGuard,
  BLOCKED_IPV4_RANGES,
  BLOCKED_IPV6_RANGES,
  expandIPv6,
  parseCidr,
  unwrapIPv4Mapped,
} from "../src/address-guard.js";

const guard = new AddressGuard();

function ipv4ToInt(address: string): number {
  return address.split(".").reduce((acc, octet) => acc * 256 + Number.parseInt(octet, 10), 0);
}

function intToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}

/** First, middle and last address of an IPv4 CIDR, plus the neighbours just outside it. */
function ipv4Bounds(cidr: string) {
  const { address, prefix } = parseCidr(cidr);
  const size = 2 ** (32 - prefix);
  const first = ipv4ToInt(address);
  const last = first + size - 1;
  return {
    inside: [first, first + Math.floor(size / 2), last].map(intToIpv4),
    before: first > 0 ? intToIpv4(first - 1) : null,
    after: last < 2 ** 32 - 1 ? intToIpv4(last + 1) : null,
  };
}

describe("AddressGuard: every blocked IPv4 range (§4.3)", () => {
  // Spec-mandated ranges, asserted explicitly so removing one from the table fails a test.
  it.each([
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "0.0.0.0/8",
    "100.64.0.0/10",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ])("the spec's %s is in the block table", (cidr) => {
    expect(BLOCKED_IPV4_RANGES.map((range) => range.cidr)).toContain(cidr);
  });

  for (const range of BLOCKED_IPV4_RANGES) {
    const bounds = ipv4Bounds(range.cidr);
    it(`blocks the first, middle and last address of ${range.cidr}`, () => {
      for (const address of bounds.inside) {
        const verdict = guard.check(address);
        expect(verdict.allowed, address).toBe(false);
        if (!verdict.allowed) expect(verdict.reason).toContain(range.cidr);
      }
    });
  }

  it("blocks the cloud metadata endpoint specifically", () => {
    expect(guard.check("169.254.169.254")).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("cloud metadata") as unknown,
    });
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "93.184.215.14",
    "9.255.255.255", // just below 10/8
    "11.0.0.0", // just above 10/8
    "172.15.255.255", // just below 172.16/12
    "172.32.0.0", // just above 172.16/12
    "192.167.255.255",
    "192.169.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "223.255.255.255", // just below multicast
  ])("allows the public address %s", (address) => {
    expect(guard.check(address)).toEqual({ allowed: true, address });
  });
});

describe("AddressGuard: IPv6", () => {
  it.each(["::1/128", "fc00::/7", "fe80::/10"])("the spec's %s is covered", (cidr) => {
    const { address } = parseCidr(cidr);
    expect(guard.check(address).allowed).toBe(false);
  });

  for (const range of BLOCKED_IPV6_RANGES) {
    it(`blocks the network address of ${range.cidr}`, () => {
      expect(guard.check(parseCidr(range.cidr).address).allowed).toBe(false);
    });
  }

  it.each([
    ["::1", "loopback"],
    ["::", "unspecified"],
    ["fd12:3456:789a::1", "unique local"],
    ["fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "unique local (last)"],
    ["fe80::1", "link-local"],
    ["fe80::1%eth0", "link-local with zone id"],
    ["febf:ffff::1", "link-local (last /10)"],
    ["ff02::1", "multicast"],
    ["2001:db8::dead:beef", "documentation"],
    ["64:ff9b::a00:1", "NAT64 of 10.0.0.1"],
    ["2002:7f00:1::", "6to4 of 127.0.0.1"],
    ["[::1]", "bracketed URL form"],
  ])("blocks %s (%s)", (address) => {
    expect(guard.check(address).allowed).toBe(false);
  });

  it.each(["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:81b::200e"])(
    "allows the public address %s",
    (address) => {
      expect(guard.check(address).allowed).toBe(true);
    },
  );

  it.each([
    ["::ffff:127.0.0.1", false],
    ["::ffff:7f00:1", false],
    ["::ffff:10.1.2.3", false],
    ["::ffff:169.254.169.254", false],
    ["::ffff:0.0.0.0", false],
    ["::ffff:8.8.8.8", true],
  ])("judges IPv4-mapped %s by its IPv4 address (allowed: %s)", (address, allowed) => {
    expect(guard.check(address).allowed).toBe(allowed);
  });
});

describe("AddressGuard: non-addresses and allow-lists", () => {
  it.each(["localhost", "example.com", "", "999.1.1.1", "1.2.3", "::g"])(
    "blocks %j because it is not an IP",
    (value) => {
      expect(guard.check(value)).toMatchObject({ allowed: false, reason: "not an IP address" });
    },
  );

  it("exempts exactly the allow-listed CIDRs and nothing else", () => {
    const relaxed = new AddressGuard({ allowCidrs: ["127.0.0.1/32", "172.18.0.0/16"] });
    expect(relaxed.check("127.0.0.1").allowed).toBe(true);
    expect(relaxed.check("::ffff:127.0.0.1").allowed).toBe(true);
    expect(relaxed.check("172.18.0.5").allowed).toBe(true);
    expect(relaxed.check("127.0.0.2").allowed).toBe(false);
    expect(relaxed.check("172.19.0.1").allowed).toBe(false);
    expect(relaxed.check("169.254.169.254").allowed).toBe(false);
  });

  it.each(["not-a-cidr", "10.0.0.0/33", "::/129", "10.0.0.0/abc"])(
    "rejects the malformed allow-list entry %s at construction",
    (cidr) => {
      expect(() => new AddressGuard({ allowCidrs: [cidr] })).toThrow(RangeError);
    },
  );
});

describe("AddressGuard.checkUrl", () => {
  it.each([
    "file:///etc/passwd",
    "gopher://example.com/",
    "ftp://example.com/",
    "data:text/plain,x",
  ])("blocks the scheme of %s", (url) => {
    expect(guard.checkUrl(new URL(url))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("only http: and https:") as unknown,
    });
  });

  it.each([
    "http://127.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]:8080/",
    "http://[::ffff:127.0.0.1]/",
    "http://0x7f000001/", // WHATWG URL normalises hex and integer forms to dotted quads
    "http://2130706433/",
    "http://0177.0.0.1/",
    "https://10.0.0.1:8443/admin",
  ])("blocks the literal-IP URL %s before any connection", (url) => {
    expect(guard.checkUrl(new URL(url))?.allowed).toBe(false);
  });

  it("defers hostnames to post-resolution checks and allows public literals", () => {
    expect(guard.checkUrl(new URL("https://example.com/"))).toBeNull();
    expect(guard.checkUrl(new URL("http://8.8.8.8/"))?.allowed).toBe(true);
  });
});

describe("IPv6 helpers", () => {
  it("expands compressed and dotted forms", () => {
    expect(expandIPv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIPv6("fe80::1:2")).toEqual([0xfe80, 0, 0, 0, 0, 0, 1, 2]);
    expect(expandIPv6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    expect(expandIPv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("unwraps only IPv4-mapped addresses", () => {
    expect(unwrapIPv4Mapped("::ffff:c000:280")).toBe("192.0.2.128");
    expect(unwrapIPv4Mapped("::1")).toBeNull();
    expect(unwrapIPv4Mapped("2001:db8::ffff:1:1")).toBeNull();
  });
});
