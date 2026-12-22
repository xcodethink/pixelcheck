/**
 * The URL guard must reach the same verdict for every spelling of an address.
 *
 * Before this table existed the guard compared spellings, and a browser
 * resolves all of these to the same host: `[::ffff:127.0.0.1]`, `app.localhost`
 * and `localhost.` reached a page served on this machine, and
 * `[::ffff:a9fe:a9fe]` is the cloud metadata address. Only `assertSafeUrl` is
 * called, so the table runs unchanged against any version of the guard.
 *
 * `localhost`, 127.0.0.0/8 and `[::1]` (the forms the URL parser turns
 * `127.1`, `2130706433` and `0x7f.1` into) open by default; every other
 * spelling of this machine is still refused unless allowPrivate is set.
 */

import { describe, it, expect } from "vitest";
import { assertSafeUrl, UnsafeUrlError } from "../src/core/url-guard.js";

/** This machine as a page is usually addressed: opened by default and with allowPrivate. */
const EXPLICIT_LOOPBACK = [
  "http://localhost/",
  "http://localhost:3000/admin",
  "http://LOCALHOST/",
  "http://127.0.0.1/",
  "http://127.0.0.1./",
  "http://127.1/",
  "http://2130706433/",
  "http://0x7f.1/",
  "http://[::1]/",
];

/** Other spellings of this machine: blocked by default, allowed by allowPrivate. */
const LOOPBACK = [
  "http://localhost./",
  "http://localhost../",
  "http://app.localhost/",
  "http://foo.localhost./",
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:7f00:1]/",
  "http://[0:0:0:0:0:ffff:7f00:1]/",
  "http://[::ffff:0:7f00:1]/",
  "http://[::127.0.0.1]/",
  "http://[::]/",
  "http://0.0.0.0:8080/",
];

/** Private and internal networks: blocked by default, allowed by allowPrivate. */
const PRIVATE = [
  "http://10.0.0.1/",
  "http://[::ffff:10.0.0.1]/",
  "http://[::ffff:a00:1]/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.1.1/",
  "http://[::ffff:c0a8:101]/",
  "http://100.64.0.1/",
  "http://[fd12:3456::1]/",
  "http://[fc00::1]/",
  "http://[64:ff9b::a00:1]/",
  // NAT64 local-use (64:ff9b:1::/48) is not globally reachable. The first
  // embeds 127.0.0.1 in the /48 layout and 8.8.8.8 in the last 32 bits,
  // which used to be the only position read; the second is 8.8.8.8 alone.
  "http://[64:ff9b:1:7f00:0:100:808:808]/",
  "http://[64:ff9b:1::808:808]/",
  "http://[2002:a00:1::]/",
];

/**
 * Link-local: blocked by default and with allowPrivate, since clouds run
 * internal services there; opened only by an entry naming the address.
 */
const LINK_LOCAL = ["http://169.254.1.1/", "http://[fe80::1]/", "http://[febf::1]/"];

/** Cloud metadata: blocked under every configuration. */
const METADATA = [
  "http://169.254.169.254/latest/meta-data/",
  "http://2852039166/",
  "http://[::ffff:169.254.169.254]/",
  "http://[::ffff:a9fe:a9fe]/",
  "http://[::a9fe:a9fe]/",
  "http://[64:ff9b::a9fe:a9fe]/",
  // 169.254.169.254 in the NAT64 local-use range, /48 and /96 layouts.
  "http://[64:ff9b:1:a9fe:a9:fe00::]/",
  "http://[64:ff9b:1::a9fe:a9fe]/",
  "http://[2002:a9fe:a9fe::]/",
  "http://169.254.170.2/v2/credentials",
  "http://100.100.100.200/latest/meta-data/",
  "http://[::ffff:6464:64c8]/",
  "http://[fd00:ec2::254]/",
  "http://[fd00:ec2::23]/", // EKS Pod Identity agent
  "http://[fd00:ec2:0:0:0:0:0:23]/",
  "http://metadata.google.internal/computeMetadata/v1/",
  "http://metadata.google.internal./",
  "http://METADATA.GOOGLE.INTERNAL/",
  "http://metadata/computeMetadata/v1/",
];

/** Public hosts: allowed. */
const PUBLIC = [
  "https://example.com/",
  "http://8.8.8.8/",
  "http://[2606:4700:4700::1111]/",
  "http://[::ffff:8.8.8.8]/",
  "http://localhost.example.com/",
  "http://metadata.example.com/",
  "http://172.32.0.1/",
  "http://100.128.0.1/",
];

const blocked = (url: string, allowPrivate: boolean): boolean => {
  try {
    assertSafeUrl(url, { allowPrivate });
    return false;
  } catch (err) {
    if (err instanceof UnsafeUrlError) return true;
    throw err;
  }
};

describe("assertSafeUrl — every spelling gets the same verdict", () => {
  describe("explicit loopback", () => {
    for (const url of EXPLICIT_LOOPBACK) {
      it(`opens ${url} by default and with allowPrivate`, () => {
        expect(blocked(url, false)).toBe(false);
        expect(blocked(url, true)).toBe(false);
      });
    }
  });

  describe("loopback", () => {
    for (const url of LOOPBACK) {
      it(`blocks ${url} by default and allows it with allowPrivate`, () => {
        expect(blocked(url, false)).toBe(true);
        expect(blocked(url, true)).toBe(false);
      });
    }
  });

  describe("private networks", () => {
    for (const url of PRIVATE) {
      it(`blocks ${url} by default and allows it with allowPrivate`, () => {
        expect(blocked(url, false)).toBe(true);
        expect(blocked(url, true)).toBe(false);
      });
    }
  });

  describe("link-local", () => {
    for (const url of LINK_LOCAL) {
      it(`blocks ${url} by default and with allowPrivate, and opens it only for an entry naming it`, () => {
        expect(blocked(url, false)).toBe(true);
        expect(blocked(url, true)).toBe(true);
        expect(() => assertSafeUrl(url, { allowLinkLocal: true })).not.toThrow();
      });
    }
  });

  describe("cloud metadata", () => {
    for (const url of METADATA) {
      it(`blocks ${url} even with allowPrivate`, () => {
        expect(blocked(url, false)).toBe(true);
        expect(blocked(url, true)).toBe(true);
      });
    }
  });

  describe("public hosts", () => {
    for (const url of PUBLIC) {
      it(`allows ${url}`, () => {
        expect(blocked(url, false)).toBe(false);
      });
    }
  });

  it("names the metadata endpoint in the error", () => {
    expect(() => assertSafeUrl("http://[::ffff:a9fe:a9fe]/", { allowPrivate: true })).toThrow(
      /metadata/,
    );
  });

  it("says how to allow a blocked private address, and that metadata cannot be allowed", () => {
    expect(() => assertSafeUrl("http://app.localhost:3000/")).toThrow(/use localhost, 127\.0\.0\.1 or \[::1\] with the same port/);
    expect(() => assertSafeUrl("http://10.0.0.1/")).toThrow(/PIXELCHECK_ALLOW_PRIVATE=1/);
    expect(() => assertSafeUrl("http://169.254.169.254/")).toThrow(/no setting allows it/);
    expect(() => assertSafeUrl("http://169.254.169.254/")).not.toThrow(/PIXELCHECK_ALLOW_PRIVATE/);
  });

  it("blocks non-http(s) schemes under every configuration", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ftp://example.com/"]) {
      expect(blocked(url, false)).toBe(true);
      expect(blocked(url, true)).toBe(true);
    }
  });

  it("rejects an unparseable URL", () => {
    expect(blocked("not a url", false)).toBe(true);
  });
});
