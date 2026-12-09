/**
 * `scrubHar` / `scrubHarFile`: what an audit's network log keeps and what it
 * loses. The real-browser version of the sign-in case is
 * tests/integration/har-scrub.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { scrubHar, scrubHarFile, secretForms, MAX_HAR_BYTES } from "../src/core/har-scrub.js";

type Json = Record<string, unknown>;
const h = (name: string, value: string) => ({ name, value });

function entry(over: { request?: Json; response?: Json } = {}): Json {
  return {
    startedDateTime: "2026-12-08T00:00:00.000Z",
    time: 1,
    request: {
      method: "GET",
      url: "https://app.example/page",
      httpVersion: "HTTP/1.1",
      headers: [h("Accept", "*/*")],
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: 0,
      ...over.request,
    },
    response: {
      status: 200,
      statusText: "OK",
      httpVersion: "HTTP/1.1",
      headers: [h("Content-Type", "text/html")],
      cookies: [],
      content: { size: 0, mimeType: "text/html" },
      redirectURL: "",
      headersSize: -1,
      bodySize: 0,
      ...over.response,
    },
    cache: {},
    timings: { send: 0, wait: 0, receive: 0 },
  };
}

function har(...entries: Json[]): Json {
  return { log: { version: "1.2", creator: { name: "Playwright", version: "1" }, entries } };
}

function entriesOf(value: unknown): Json[] {
  return ((value as Json).log as Json).entries as Json[];
}

describe("scrubHar — headers and cookies", () => {
  it("drops credential headers in any case and keeps the rest", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              headers: [h("Accept", "*/*"), h("cookie", "sid=1"), h("Authorization", "Bearer x"), h("Proxy-Authorization", "Basic y")],
            },
            response: { headers: [h("Content-Type", "text/html"), h("Set-Cookie", "sid=2; HttpOnly")] },
          }),
        ),
      ),
    )[0];
    expect((out.request as Json).headers).toEqual([h("Accept", "*/*")]);
    expect((out.response as Json).headers).toEqual([h("Content-Type", "text/html")]);
  });

  it("redacts the value of a custom credential header and keeps its name", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              headers: [h("X-API-Key", "k-1"), h("X-Auth-Token", "t-1"), h("x-session-id", "s-1"), h("X-CSRF-Token", "c-1"), h("X-Request-Id", "r-1")],
            },
          }),
        ),
      ),
    )[0];
    expect((out.request as Json).headers).toEqual([
      h("X-API-Key", "[redacted]"),
      h("X-Auth-Token", "[redacted]"),
      h("x-session-id", "[redacted]"),
      h("X-CSRF-Token", "[redacted]"),
      h("X-Request-Id", "r-1"),
    ]);
  });

  it("empties the HAR cookies arrays", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: { cookies: [{ name: "sid", value: "1" }] },
            response: { cookies: [{ name: "sid", value: "2", httpOnly: true }] },
          }),
        ),
      ),
    )[0];
    expect((out.request as Json).cookies).toEqual([]);
    expect((out.response as Json).cookies).toEqual([]);
  });
});

describe("scrubHar — addresses", () => {
  it("redacts the request URL and rebuilds queryString from it", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              url: "https://app.example/reset?token=abc123&lang=en",
              queryString: [h("token", "abc123"), h("lang", "en")],
            },
          }),
        ),
      ),
    )[0];
    const request = out.request as Json;
    expect(request.url).toBe("https://app.example/reset?token=[redacted]&lang=en");
    expect(request.queryString).toEqual([h("token", "[redacted]"), h("lang", "en")]);
  });

  it("redacts a relative Location, a Referer and the redirect URL", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: { headers: [h("Referer", "https://app.example/cb?code=1&state=2")] },
            response: {
              status: 302,
              headers: [h("Location", "/welcome?session=s3cr3t&tab=1")],
              redirectURL: "/welcome?session=s3cr3t&tab=1",
            },
          }),
        ),
      ),
    )[0];
    expect((out.request as Json).headers).toEqual([h("Referer", "https://app.example/cb?code=[redacted]&state=[redacted]")]);
    expect((out.response as Json).headers).toEqual([h("Location", "/welcome?session=[redacted]&tab=1")]);
    expect((out.response as Json).redirectURL).toBe("/welcome?session=[redacted]&tab=1");
  });
});

describe("scrubHar — request bodies", () => {
  it("redacts credential fields of a form body and keeps the others byte for byte", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              method: "POST",
              postData: {
                mimeType: "application/x-www-form-urlencoded",
                text: "username=a%40b.example&password=Probe+pass%21&remember=on",
                params: [h("username", "a@b.example"), h("password", "Probe pass!"), h("remember", "on")],
              },
            },
          }),
        ),
      ),
    )[0];
    const postData = (out.request as Json).postData as Json;
    expect(postData.text).toBe("username=a%40b.example&password=[redacted]&remember=on");
    expect(postData.params).toEqual([h("username", "a@b.example"), h("password", "[redacted]"), h("remember", "on")]);
  });

  it("redacts credential fields of a JSON body, nested ones included", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              method: "POST",
              postData: {
                mimeType: "application/json",
                text: JSON.stringify({ user: { email: "a@b.example", password: "pw-1" }, otp: 123456, items: [{ apiKey: "k-1" }] }),
              },
            },
          }),
        ),
      ),
    )[0];
    const body = JSON.parse(((out.request as Json).postData as Json).text as string);
    expect(body).toEqual({ user: { email: "a@b.example", password: "[redacted]" }, otp: "[redacted]", items: [{ apiKey: "[redacted]" }] });
  });

  it("redacts every value under a credential-named key that holds a list or an object", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            request: {
              method: "POST",
              postData: {
                mimeType: "application/json",
                text: JSON.stringify({
                  password: { old: "Old-pass-1", new: "New-pass-2", confirm: "" },
                  refresh_tokens: ["tok-one", "tok-two", 42],
                  credentials: [{ kind: "pin", value: 1234, remember: true, hint: null }],
                  user: "alice",
                }),
              },
            },
          }),
        ),
      ),
    )[0];
    const text = ((out.request as Json).postData as Json).text as string;
    for (const leaked of ["Old-pass-1", "New-pass-2", "tok-one", "tok-two", "1234", "pin"]) {
      expect(text).not.toContain(leaked);
    }
    // The shape stays readable: keys, empty strings, booleans and null are kept.
    expect(JSON.parse(text)).toEqual({
      password: { old: "[redacted]", new: "[redacted]", confirm: "" },
      refresh_tokens: ["[redacted]", "[redacted]", "[redacted]"],
      credentials: [{ kind: "[redacted]", value: "[redacted]", remember: true, hint: null }],
      user: "alice",
    });
  });

  it("redacts credential fields of a JSON response, such as the token a sign-in returns", () => {
    const out = entriesOf(
      scrubHar(
        har(
          entry({
            response: {
              content: {
                size: 60,
                mimeType: "application/json; charset=utf-8",
                text: JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", user: { name: "Ann" } }),
              },
            },
          }),
        ),
      ),
    )[0];
    const body = JSON.parse(((out.response as Json).content as Json).text as string);
    expect(body).toEqual({ access_token: "[redacted]", refresh_token: "[redacted]", user: { name: "Ann" } });
  });

  it("leaves an HTML response alone apart from known values", () => {
    const html = '<a href="/x?token=page-link">x</a> password: shown on the page';
    const out = entriesOf(
      scrubHar(har(entry({ response: { content: { size: html.length, mimeType: "text/html", text: html } } }))),
    )[0];
    expect(((out.response as Json).content as Json).text).toBe(html);
  });

  it("leaves a JSON body with nothing to redact exactly as it was", () => {
    const text = '{\n  "query": "shoes",  "page": 2\n}';
    const out = entriesOf(
      scrubHar(har(entry({ request: { method: "POST", postData: { mimeType: "application/json", text } } }))),
    )[0];
    expect(((out.request as Json).postData as Json).text).toBe(text);
  });

  it("redacts a credential part of a multipart body and leaves a file part alone", () => {
    const text = [
      "--b",
      'Content-Disposition: form-data; name="password"',
      "",
      "pw-2",
      "--b",
      'Content-Disposition: form-data; name="token"; filename="token.txt"',
      "Content-Type: text/plain",
      "",
      "file-bytes",
      "--b--",
    ].join("\r\n");
    const out = entriesOf(
      scrubHar(har(entry({ request: { method: "POST", postData: { mimeType: "multipart/form-data; boundary=b", text } } }))),
    )[0];
    const scrubbed = ((out.request as Json).postData as Json).text as string;
    expect(scrubbed).not.toContain("pw-2");
    expect(scrubbed).toContain("[redacted]");
    expect(scrubbed).toContain("file-bytes");
  });
});

describe("scrubHar — known secret values", () => {
  it("replaces every form of a known value anywhere, response bodies included", () => {
    const secret = 'v@l ue!"\\x';
    const forms = secretForms([secret]);
    const out = scrubHar(
      har(
        entry({
          request: {
            method: "POST",
            url: `https://app.example/q?note=${encodeURIComponent(secret)}`,
            postData: { mimeType: "text/plain", text: `free text ${secret}` },
          },
          response: { content: { size: 10, mimeType: "application/json", text: JSON.stringify({ echo: secret }) } },
        }),
      ),
      [secret],
    );
    const text = JSON.stringify(out);
    for (const form of forms) expect(text.includes(form), form).toBe(false);
    expect(text).toContain("[REDACTED]");
  });

  it("does not touch a base64-encoded response body", () => {
    const body = Buffer.from("binary with secret-1234 inside").toString("base64");
    const out = entriesOf(
      scrubHar(har(entry({ response: { content: { size: 1, mimeType: "image/png", encoding: "base64", text: body } } })), ["secret-1234"]),
    )[0];
    expect(((out.response as Json).content as Json).text).toBe(body);
  });

  it("lists the typed, URL-encoded, form-encoded and JSON-escaped forms, longest first", () => {
    const forms = secretForms(['a b!"']);
    expect(forms).toEqual(expect.arrayContaining(['a b!"', "a%20b!%22", "a+b%21%22", 'a b!\\"']));
    for (let i = 1; i < forms.length; i++) expect(forms[i - 1].length).toBeGreaterThanOrEqual(forms[i].length);
  });

  it("rejects something that is not a HAR", () => {
    expect(() => scrubHar({ log: {} })).toThrow(/not a HAR/);
  });
});

describe("scrubHarFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "har-scrub-file-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes the scrubbed copy owner-only and deletes the recording", () => {
    const raw = path.join(dir, "network.unscrubbed.har");
    const final = path.join(dir, "network.har");
    fs.writeFileSync(raw, JSON.stringify(har(entry({ request: { headers: [h("Cookie", "sid=1")] } }))));
    expect(scrubHarFile(raw, final, [])).toEqual({ status: "written" });
    expect(fs.existsSync(raw)).toBe(false);
    expect(fs.readFileSync(final, "utf-8")).not.toContain("sid=1");
    if (process.platform !== "win32") expect(fs.statSync(final).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(["network.har"]);
  });

  it("reports a missing recording without writing anything", () => {
    expect(scrubHarFile(path.join(dir, "nope.har"), path.join(dir, "network.har"))).toEqual({ status: "missing" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("deletes a recording it cannot parse instead of keeping it unscrubbed", () => {
    const raw = path.join(dir, "network.unscrubbed.har");
    fs.writeFileSync(raw, '{"log": {"entries": [ truncated');
    const result = scrubHarFile(raw, path.join(dir, "network.har"));
    expect(result.status).toBe("dropped");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("deletes a recording that is not a HAR", () => {
    const raw = path.join(dir, "network.unscrubbed.har");
    fs.writeFileSync(raw, JSON.stringify({ hello: "world" }));
    expect(scrubHarFile(raw, path.join(dir, "network.har")).status).toBe("dropped");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("does not read a recording over the size limit", () => {
    const raw = path.join(dir, "network.unscrubbed.har");
    fs.writeFileSync(raw, "");
    fs.truncateSync(raw, MAX_HAR_BYTES + 1);
    const result = scrubHarFile(raw, path.join(dir, "network.har"));
    expect(result).toMatchObject({ status: "dropped" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
