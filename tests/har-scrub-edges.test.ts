/**
 * The network log an audit keeps, when a recording is not as Playwright
 * writes it today: whatever cannot be read as expected is kept as it is or
 * taken out, never left with a credential in it, and never kept unscrubbed.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { scrubHar, scrubHarFile, secretForms } from "../src/core/har-scrub.js";
import { REDACTED } from "../src/core/url-redaction.js";

/** What a person typed: nothing in its shape says that it is secret. */
const TYPED = "blue horse";
const encoded = (part: object): string => Buffer.from(JSON.stringify(part)).toString("base64url");
/** A sign-in token as a server makes one, new for every run: its shape alone gives it away. */
const token = [encoded({ alg: "HS256", typ: "JWT" }), encoded({ sub: "someone" }), randomBytes(32).toString("base64url")].join(".");

const entryOf = (entry: unknown): any => (scrubHar({ log: { entries: [entry] } }) as any).log.entries[0];
const bodyOf = (postData: unknown): any => entryOf({ request: { url: "https://a.test/", postData } }).request.postData;
const nested = (depth: number, inside: unknown): unknown => (depth === 0 ? inside : { a: nested(depth - 1, inside) });

describe("an entry of the network log that is not as expected", () => {
  it("is kept as it is where it holds nothing to look at", () => {
    for (const entry of [null, "text", { request: "none", response: 7 }, { request: {}, response: {} }]) {
      expect(entryOf(entry)).toEqual(entry);
    }
    const odd = { request: { url: 7, headers: "none", postData: null }, response: { headers: null, cookies: "none", content: "none", redirectURL: null } };
    expect(entryOf(odd)).toEqual(odd);
    expect(entryOf({ request: { url: "https://a.test/", queryString: "a=b" } }).request.queryString).toBe("a=b");
  });

  it("loses its credentials all the same when some headers are not headers", () => {
    const headers = [null, { value: "x", name: 7 }, { name: "Cookie", value: 7 }, { name: "X-Api-Key", value: "" }, { name: "X-Api-Key", value: TYPED }, { name: "Accept", value: 7 }];
    expect(entryOf({ request: { headers } }).request.headers).toEqual([null, headers[1], headers[3], { name: "X-Api-Key", value: REDACTED }, headers[5]]);
  });

  it("has each parameter judged by itself when the address cannot be read", () => {
    const queryString = [{ name: "password", value: TYPED }, { name: "page", value: "2" }, { name: "token", value: "" }, { name: token, value: "x" }, "odd"];
    expect(entryOf({ request: { url: "not an address", queryString } }).request.queryString).toEqual([
      { name: "password", value: REDACTED },
      { name: "page", value: "2" },
      { name: "token", value: "" },
      { name: REDACTED, value: "" },
      "odd",
    ]);
  });
});

describe("a relative address in the network log", () => {
  it("loses its token and stays relative, in every form", () => {
    const location = (value: string): string => entryOf({ response: { headers: [{ name: "Location", value }] } }).response.headers[0].value;
    for (const place of ["/reset", "reset", "//b.test/reset"]) {
      expect(location(`${place}?token=blue&page=2`)).toBe(`${place}?token=${REDACTED}&page=2`);
    }
  });
});

describe("a body in the network log", () => {
  const json = (inside: unknown): string => bodyOf({ mimeType: "application/json", text: JSON.stringify(inside) }).text;

  it("is searched to any depth, and what lies deeper than that is taken out", () => {
    for (const depth of [1, 60, 64, 65, 70, 200]) {
      expect(json(nested(depth, { password: TYPED })), `${depth} deep`).not.toContain(TYPED);
      expect(json({ password: nested(depth, TYPED) }), `${depth} deep under its name`).not.toContain(TYPED);
      expect(json(nested(depth, token)), `a token ${depth} deep`).not.toContain(token);
    }
  });

  it("loses the credential among its form fields, with or without a kind", () => {
    const params = [{ name: "password", value: TYPED }, { name: "note", value: "hello" }];
    expect(bodyOf({ params }).params).toEqual([{ name: "password", value: REDACTED }, params[1]]);
    const part = (name: string, value: string): string => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const text = bodyOf({ mimeType: "multipart/form-data; boundary=b", text: `${part("password", TYPED)}${part("note", "hello")}--b--` }).text;
    expect(text).toBe(`${part("password", REDACTED)}${part("note", "hello")}--b--`);
  });
});

describe("the file", () => {
  let dir: string;
  beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "har-edges-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is not written when the recording cannot be read as a file", () => {
    const raw = path.join(dir, "raw.har");
    fs.mkdirSync(raw);
    expect(scrubHarFile(raw, path.join(dir, "network.har"), [TYPED])).toMatchObject({ status: "dropped", reason: expect.stringContaining("EISDIR") });
    expect(fs.existsSync(path.join(dir, "network.har"))).toBe(false);
  });

  it("is not kept, and nor is the recording, when it cannot be written where it belongs", () => {
    const raw = path.join(dir, "raw.har");
    fs.writeFileSync(raw, JSON.stringify({ log: { entries: [] } }));
    expect(scrubHarFile(raw, path.join(dir, "gone", "network.har"))).toMatchObject({ status: "dropped" });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("the forms of a secret", () => {
  it("are none for an empty one, which is in every text", () => {
    expect(secretForms(["", "a b"])).toEqual(["a%20b", "a b", "a+b"]);
  });
});
