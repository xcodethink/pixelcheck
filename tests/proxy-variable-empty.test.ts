/**
 * An empty proxy variable counts as not set.
 *
 * `HTTPS_PROXY=""` used to stop the lower-case `https_proxy` from being
 * read: the guard then went direct, or through ALL_PROXY, instead of through
 * the proxy the user had set, and `doctor` said there was no proxy.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./helpers/agent-component-loaded.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { proxyVariable, UNREADABLE_PROXY_SCHEME, upstreamFromEnv } from "../src/core/net-guard/policy.js";
import { runDoctor } from "../src/commands/doctor.js";

describe("proxy variables: an empty one does not hide the other case", () => {
  it("reads the lower-case variable when the upper-case one is empty or blank", () => {
    for (const empty of ["", "  "]) {
      const up = upstreamFromEnv({ HTTPS_PROXY: empty, https_proxy: "http://corp.example:3128" });
      expect(up.https?.href).toBe("http://corp.example:3128/");
    }
    expect(upstreamFromEnv({ HTTP_PROXY: "", http_proxy: "corp.example:8080" }).http?.href).toBe(
      "http://corp.example:8080/",
    );
  });

  it("prefers the lower-case variable over ALL_PROXY when the upper-case one is empty", () => {
    const up = upstreamFromEnv({ HTTPS_PROXY: "", https_proxy: "http://corp.example:3128", ALL_PROXY: "http://all.example:1" });
    expect(up.https?.href).toBe("http://corp.example:3128/");
  });

  it("names the lower-case variable when its value is not a proxy address", () => {
    const up = upstreamFromEnv({ HTTPS_PROXY: "", https_proxy: "proxy example" });
    expect(up.https?.protocol).toBe(UNREADABLE_PROXY_SCHEME);
    expect(up.https?.pathname).toBe("https_proxy");
  });

  it("reads no_proxy when NO_PROXY is empty", () => {
    expect(upstreamFromEnv({ NO_PROXY: "", no_proxy: "internal.example" }).noProxy).toEqual(["internal.example"]);
  });

  it("still prefers a set upper-case variable", () => {
    expect(proxyVariable({ HTTPS_PROXY: "http://a:1", https_proxy: "http://b:2" }, "HTTPS_PROXY")).toEqual({
      name: "HTTPS_PROXY",
      value: "http://a:1",
    });
    expect(proxyVariable({ HTTPS_PROXY: "", https_proxy: "" }, "HTTPS_PROXY")).toBeUndefined();
  });
});

describe("doctor reads proxy variables the way the guard does", () => {
  const KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "PIXELCHECK_HOME"];
  const saved: Record<string, string | undefined> = {};
  let tmpRoot: string;

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-variable-empty-"));
    process.env.PIXELCHECK_HOME = path.join(tmpRoot, "home");
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("shows the lower-case proxy when the upper-case variable is empty", async () => {
    process.env.HTTPS_PROXY = "";
    process.env.https_proxy = "http://corp.example:3128";
    process.env.NO_PROXY = "";
    process.env.no_proxy = "internal.example";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    const check = r.checks.find((c) => c.name === "Network proxy");
    expect(check?.status).toBe("ok");
    expect(check?.message).toContain("HTTPS_PROXY=http://corp.example:3128");
    expect(check?.message).toContain("NO_PROXY=internal.example");
  });

  it("does not count a blank variable as a proxy", async () => {
    process.env.HTTPS_PROXY = "  ";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(r.checks.find((c) => c.name === "Network proxy")?.status).toBe("skip");
  });
});
