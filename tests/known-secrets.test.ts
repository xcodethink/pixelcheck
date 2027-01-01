/** Every way a password can be written is found, and little else is. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { _forgetKnownSecretsForTests, neverShow, replyWithoutKnownSecrets, withoutKnownSecrets, withoutKnownSecretsDeep } from "../src/core/known-secrets.js";
import { redactText, redactUrl } from "../src/core/url-redaction.js";
import { PASSWORD } from "./helpers/find-secret.js";

afterEach(_forgetKnownSecretsForTests);

const HTML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** `value` as a page, a log or a network client could have it. */
const FORMS: Array<[string, (value: string) => string]> = [
  ["as it is", (v) => v],
  ["with encodeURIComponent", encodeURIComponent],
  ["with encodeURI", encodeURI],
  ["percent codes in lowercase", (v) => encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (c) => c.toLowerCase())],
  ["as a form sends it", (v) => new URLSearchParams({ p: v }).toString().slice(2)],
  ["as the address bar has it", (v) => new URL(`https://a.example/?p=${v}`).search.slice(3)],
  ["in JSON", (v) => JSON.stringify(v).slice(1, -1)],
  ["in JSON with every character in ASCII", (v) => JSON.stringify(v).slice(1, -1).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)],
  ["in JSON with escaped slashes", (v) => JSON.stringify(v).slice(1, -1).replace(/\//g, "\\/")],
  ["in JSON inside JSON", (v) => JSON.stringify(JSON.stringify(v)).slice(3, -3)],
  ["in an address inside an address", (v) => encodeURIComponent(encodeURIComponent(v))],
  ["in HTML with numbers", (v) => v.replace(/[^A-Za-z0-9 ]/gu, (c) => `&#${c.codePointAt(0)!};`)],
  ["in HTML", (v) => v.replace(/[&<>"']/g, (c) => HTML[c]!)],
  ["in Base64", (v) => Buffer.from(v).toString("base64")],
  ["in a Basic authorization header", (v) => `Basic ${Buffer.from(`alice:${v}`).toString("base64")}`],
  ["in Base64 for addresses", (v) => Buffer.from(v).toString("base64url")],
];

/** The parts of a form that a reader could put the value together from. */
const leftOf = (form: string): string => withoutKnownSecrets(`before ${form} after`);

describe.each([
  ["with signs that every encoding writes differently", PASSWORD],
  ["with a slash, a sign of HTML and a character of four bytes", "pa/ss<w>ord'\u{1F511}!"],
  ["with letters only", "correcthorsebattery"],
])("a value %s", (_what, value) => {
  it.each(FORMS)("is taken out %s", (_how, form) => {
    neverShow(value);
    const left = leftOf(form(value));

    expect(left).toContain("[REDACTED]");
    // What stands next to the value in Base64 decides the characters at its ends, so those stay.
    expect(left.replace("[REDACTED]", "").replace(/^before (Basic YWxpY2U6)?| after$/g, "").length).toBeLessThanOrEqual(4);
  });
});

describe("the beginning of a value, where a text was cut", () => {
  /** What was cut, and how the text says so. */
  const cutAt = (length: number): string => [...PASSWORD].slice(0, length).join("");
  const lengths = Array.from({ length: [...PASSWORD].length - 3 }, (_, i) => i + 3);

  it.each(lengths)("is taken out when %i characters of it are left", (length) => {
    neverShow(PASSWORD);

    expect(withoutKnownSecrets(`h2: Password ${cutAt(length)}…`)).toBe("h2: Password [REDACTED]…");
    expect(withoutKnownSecrets(`at ${cutAt(length)}...`)).toBe("at [REDACTED]...");
    expect(withoutKnownSecrets(JSON.stringify({ a: `${cutAt(length)}…` }))).toBe('{"a":"[REDACTED]…"}');
    expect(withoutKnownSecrets(`?p=${encodeURIComponent(cutAt(length))}…`)).toBe("?p=[REDACTED]…");
  });

  it("is taken out when the cut went through a percent code", () => {
    neverShow("pass/word");

    for (const left of ["pass%2Fwo…", "pass%2…", "pass%…"]) expect(withoutKnownSecrets(`?p=${left}`)).toBe("?p=[REDACTED]…");
  });

  it("is taken out of the middle of a word only when it is long", () => {
    neverShow("correct-horse");

    expect(withoutKnownSecrets("xcorrect-ho… and xcorr…")).toBe("x[REDACTED]… and xcorr…");
  });

  it("is left where nothing was cut, and when it is one or two letters", () => {
    neverShow("correct-horse");

    for (const text of ["correct", "correct-h, then …", "co…", "a correct…ion"]) {
      expect(withoutKnownSecrets(text)).toBe(text === "a correct…ion" ? "a [REDACTED]…ion" : text);
    }
  });

  it("can be that of the longest value that is kept, up to its last character but one", () => {
    const longest = "0123456789".repeat(100);
    neverShow(longest);

    for (const length of [3, 120, 400, 401, 999]) expect(withoutKnownSecrets(`key ${longest.slice(0, length)}…`)).toBe("key [REDACTED]…");
  });

  it("can be that of any of the values, and of two in one text", () => {
    const [first, second, third] = ["first-", "second-", "third-"].map((word) => word.repeat(20)) as [string, string, string];
    [second, third, first].forEach(neverShow);

    for (const value of [first, second, third]) expect(withoutKnownSecrets(`key ${value.slice(0, 50)}…`)).toBe("key [REDACTED]…");
    expect(withoutKnownSecrets(`${third.slice(0, 9)}… ${first.slice(0, 70)}...`)).toBe("[REDACTED]… [REDACTED]...");
  });
});

it("leaves a short value where it is part of a word", () => {
  neverShow("test");

  expect(withoutKnownSecrets("tests/e2e/latest.ts, password test, test123, ?p=test&q=1")).toBe("tests/e2e/latest.ts, password [REDACTED], test123, ?p=[REDACTED]&q=1");
  // A line break before it in JSON, and a "=" before it in an address inside another.
  expect(withoutKnownSecrets(JSON.stringify("Password:\ntest\n"))).toBe('"Password:\\n[REDACTED]\\n"');
  expect(withoutKnownSecrets("next=%2Fp%3Dtest%26q")).toBe("next=%2Fp%3D[REDACTED]%26q");
});

it("does not take long over a text made to be slow", () => {
  neverShow('a\\"\\\\"b c');
  const started = performance.now();

  withoutKnownSecrets(`a${"\\".repeat(200_000)}`);
  withoutKnownSecrets("%25".repeat(100_000));

  expect(performance.now() - started).toBeLessThan(1_000);
});

it("takes the longer of two values that begin alike", () => {
  neverShow("winter-2024");
  neverShow("winter-2024-spring");

  expect(withoutKnownSecrets("winter-2024-spring")).toBe("[REDACTED]");
});

it("changes nothing while no value is known", () => {
  const reply = { a: ["x"] };

  expect(withoutKnownSecretsDeep(reply)).toBe(reply);
  expect(withoutKnownSecrets("anything")).toBe("anything");
});

it("goes through lists and objects, and leaves numbers, dates and buffers alone", () => {
  neverShow("correct-horse");
  const when = new Date(0);
  const picture = Buffer.from("correct-horse");

  expect(withoutKnownSecretsDeep({ a: ["x correct-horse"], b: { c: "correct-horse", d: 3, e: null }, when, picture })).toEqual({
    a: ["x [REDACTED]"],
    b: { c: "[REDACTED]", d: 3, e: null },
    when,
    picture,
  });
});

it("takes the value out of the names in an object too", () => {
  neverShow("correct-horse");

  expect(withoutKnownSecretsDeep({ "field correct-horse": 1 })).toEqual({ "field [REDACTED]": 1 });
});

it("leaves the name of a file that is there, and no other path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "known-secrets-"));
  const file = path.join(dir, "test", "shot.png");
  try {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "");
    neverShow("test");

    expect(withoutKnownSecretsDeep({ path: file, other: path.join(dir, "test", "none.png"), text: `see ${file}` })).toEqual({
      path: file,
      other: path.join(dir, "[REDACTED]", "none.png"),
      text: `see ${path.join(dir, "[REDACTED]", "shot.png")}`,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the text of a reply", () => {
  it("that is JSON can still be read, with its numbers as they were", () => {
    neverShow("20481024");
    const text = JSON.stringify({ size: 20481024, title: 'say "20481024"', at: ["x20481024x"] });

    expect(JSON.parse(replyWithoutKnownSecrets(text))).toEqual({ size: 20481024, title: 'say "[REDACTED]"', at: ["x[REDACTED]x"] });
  });

  it("that is no JSON is cleaned as it stands, and one without a value is left as it is", () => {
    neverShow(PASSWORD);
    const pretty = '{\n  "a": 1\n}';

    expect(replyWithoutKnownSecrets(`note: ${PASSWORD}`)).toBe("note: [REDACTED]");
    expect(replyWithoutKnownSecrets(pretty)).toBe(pretty);
  });
});

it("takes the value out of what addresses and messages are redacted with", () => {
  neverShow(PASSWORD);

  expect(redactUrl(`https://a.example/find/${encodeURIComponent(PASSWORD)}?word=${encodeURIComponent(PASSWORD)}`)).toBe("https://a.example/find/[REDACTED]?word=[REDACTED]");
  expect(redactText(`the page said ${PASSWORD}`)).toBe("the page said [REDACTED]");
});
