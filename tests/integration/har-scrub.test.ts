/**
 * The network log an audit keeps must not carry the sign-in it recorded.
 *
 * A real Chromium, launched through the same wrapper the audit runner uses,
 * signs in on a fixture page that posts the password to the fixture server
 * (a real form post, so the password is on the wire), follows the redirect
 * with a token in it, and makes a JSON sign-in call with a Basic
 * `Authorization` header. The kept `network.har` must hold none of the
 * password's four forms (as typed, URL-encoded, JSON-escaped, and inside
 * the Basic header's base64), no `Cookie` / `Set-Cookie` / `Authorization`
 * header, not the session cookie's value, not the redirect token, and not
 * the value the caller passed as a known secret.
 *
 * Measured before the fix: every one of those was in the file.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createStagehandWrapper } from "../../src/core/stagehand-wrapper.js";
import type { Persona } from "../../src/core/types.js";
import {
  LOGIN_REDIRECT_TOKEN,
  LOGIN_SESSION_VALUE,
  startFixtureServer,
  type FixtureServer,
} from "../fixtures/test-site/server.js";

const USERNAME = "har-probe-user";
// A space, `!`, a quote and a backslash, so the typed, URL-encoded,
// form-encoded and JSON-escaped forms all differ.
const PASSWORD = 'Probe pass!"\\9c2a';
const KNOWN_SECRET = "known-secret-value-9c2a";

const PASSWORD_FORMS = [
  PASSWORD,
  encodeURIComponent(PASSWORD),
  new URLSearchParams({ v: PASSWORD }).toString().slice(2),
  JSON.stringify(PASSWORD).slice(1, -1),
  Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64"),
];

const persona = {
  id: "har-probe",
  display_name: "HAR probe",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "Signs in once.",
  motivation: "Sign in",
  success_criteria: "Signed in",
} as Persona;

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "har-scrub-"));
});

afterAll(async () => {
  await fixture?.close();
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) allStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) allStrings(v, out);
  return out;
}

interface HarHeader {
  name: string;
  value: string;
}
interface HarEntry {
  request: { method: string; url: string; headers: HarHeader[]; postData?: { text?: string; params?: { name: string; value: string }[] } };
  response: { status: number; headers: HarHeader[] };
}

describe("an audit's network log after signing in", () => {
  let harText = "";
  let entries: HarEntry[] = [];
  let artifactsDir = "";

  beforeAll(async () => {
    artifactsDir = path.join(workspace, "unit");
    const wrapper = await createStagehandWrapper({
      persona,
      artifactsDir,
      harSecrets: () => [KNOWN_SECRET],
    });
    try {
      const page = wrapper.page;
      await page.goto(`${fixture.url}/post-login.html`);
      await page.fill('input[name="username"]', USERNAME);
      await page.fill('input[name="password"]', PASSWORD);
      await Promise.all([page.waitForURL(/success\.html/), page.click('button[type="submit"]')]);
      const status = await page.evaluate(
        async ({ u, p, note }) => {
          const r = await fetch("/api/login", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Basic ${btoa(`${u}:${p}`)}` },
            body: JSON.stringify({ username: u, password: p, note }),
          });
          return r.status;
        },
        { u: USERNAME, p: PASSWORD, note: KNOWN_SECRET },
      );
      expect(status).toBe(200);
    } finally {
      await wrapper.close();
    }
    harText = fs.readFileSync(wrapper.harPath, "utf-8");
    entries = (JSON.parse(harText) as { log: { entries: HarEntry[] } }).log.entries;
  }, 90_000);

  it("is kept, owner-only, and the unscrubbed recording is gone", () => {
    expect(fs.readdirSync(artifactsDir)).not.toContain("network.unscrubbed.har");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(artifactsDir, "network.har")).mode & 0o777).toBe(0o600);
    }
    // Still a useful log: the sign-in post, the redirect and the JSON call.
    const logins = entries.filter((e) => e.request.url.endsWith("/api/login") && e.request.method === "POST");
    expect(logins.length).toBe(2);
    expect(entries.some((e) => e.request.url.includes("/success.html?token="))).toBe(true);
  });

  it("holds the password in none of its forms", () => {
    const strings = allStrings(JSON.parse(harText));
    for (const form of PASSWORD_FORMS) {
      expect(strings.filter((s) => s.includes(form)), form).toEqual([]);
      expect(harText.includes(form), form).toBe(false);
    }
  });

  it("has no cookie or authorization header", () => {
    const names = entries.flatMap((e) => [...e.request.headers, ...e.response.headers]).map((h) => h.name.toLowerCase());
    for (const name of ["cookie", "set-cookie", "authorization", "proxy-authorization"]) {
      expect(names, name).not.toContain(name);
    }
    expect(harText).not.toContain(LOGIN_SESSION_VALUE);
  });

  it("redacts the token in the redirect and the known secret", () => {
    expect(harText).not.toContain(LOGIN_REDIRECT_TOKEN);
    expect(harText).not.toContain(KNOWN_SECRET);
    const formPost = entries.find(
      (e) => e.request.url.endsWith("/api/login") && (e.request.postData?.params?.length ?? 0) > 0,
    );
    expect(formPost?.request.postData?.params).toContainEqual({ name: "username", value: USERNAME });
    expect(formPost?.request.postData?.params).toContainEqual({ name: "password", value: "[redacted]" });
  });
});
