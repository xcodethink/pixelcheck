/**
 * Values that must not be in anything PixelCheck says or writes, and the
 * ways such a value can be written.
 *
 * The passwords a `fill_secret` step types are kept here, from the moment
 * one was fetched until the process ends. `redactText`, `redactUrl`, the
 * logger and the reply of every tool go through {@link withoutKnownSecrets},
 * since a page can show what was typed into it, put it in an address, or
 * send it to the console.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** A value shorter than this counts only where it stands alone, so the password `test` leaves `tests/e2e` readable. */
const WHOLE_WORD_BELOW = 8;

/**
 * How `value` reads inside Base64, wherever it starts in what was encoded:
 * after a user name, as in an `Authorization` header, its characters differ
 * with the position. Only those that depend on nothing but `value` are given.
 */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].flatMap((before) => {
    const whole = Buffer.concat([Buffer.alloc(before), bytes]);
    const form = whole.toString("base64").slice(Math.ceil((before * 8) / 6), Math.floor((whole.length * 8) / 6));
    return [form, form.replace(/\+/g, "-").replace(/\//g, "_")];
  });
}

const NAMED: Record<string, string> = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos", " ": "nbsp" };

/** `text` as a pattern that matches it and nothing else. */
const forPattern = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

const anyCase = (hex: string): string => hex.replace(/[a-f]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/**
 * One character in every way it can be written: as it is, in an address or a
 * form, in HTML, and in JSON, also in JSON inside JSON. Each on its own,
 * since an address holds some of the characters encoded and others not, and
 * browsers and libraries do not agree on which.
 */
function writings(char: string): string {
  if (/[A-Za-z0-9]/.test(char)) return char;
  const code = char.codePointAt(0)!;
  const units = Array.from({ length: char.length }, (_, i) => char.charCodeAt(i).toString(16).padStart(4, "0"));
  const forms = [
    // A backslash is doubled in JSON, and a quote or a slash can have one before it.
    char === "\\" ? "\\\\{1,8}" : `\\\\{0,8}${forPattern(char)}`,
    [...Buffer.from(char)].map((byte) => `%(?:25){0,2}${anyCase(byte.toString(16).padStart(2, "0"))}`).join(""),
    units.map((unit) => `\\\\{1,8}u${anyCase(unit)}`).join(""),
    `&#0*${code};`,
    `&#[xX]0*${anyCase(code.toString(16))};`,
    ...(NAMED[char] ? [`&${NAMED[char]};`] : []),
    ...(char === " " ? ["\\+", "\\u00a0"] : []),
  ];
  return `(?:${forms.join("|")})`;
}

/** Not in the middle of a word. What an escape ends with is not a part of the word after it. */
const WORD_START = "(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2})|(?<=\\\\[nrtbf]))";
const WORD_END = "(?![A-Za-z0-9])";

/** Finds each of `values`: as it is, and encoded for a URL, in Base64, in JSON and in HTML. Null for none. */
export function secretPattern(values: Iterable<string>): RegExp | null {
  const all = [...new Set(values)]
    // Half a character is in no text that was encoded.
    .filter((value) => value !== "" && !/\p{Cs}/u.test(value))
    // The longest first: a value can be the start of another.
    .sort((a, b) => b.length - a.length)
    .flatMap((value) => {
      const written = [...value].map(writings).join("");
      return [value.length < WHOLE_WORD_BELOW ? WORD_START + written + WORD_END : written, ...base64Forms(value).filter((form) => form.length >= WHOLE_WORD_BELOW).map(forPattern)];
    });
  return all.length > 0 ? new RegExp(all.join("|"), "g") : null;
}

/** A shorter beginning of a value is left where a text was cut: two letters are the start of many words. */
const BEGINNING_MIN = 3;
/** What says that a text was cut, also in JSON, with what a cut left of a percent code before it. */
const CUT = "(?:%[0-9A-Fa-f]?)?(?=\\[?(?:…|\\.\\.\\.|\\\\{1,8}u2026))";

/**
 * Finds the beginning of `value` right before the mark of a cut: a text is
 * often cut before it comes here, and the value with it. A short beginning
 * counts only where it begins a word, as a short value does.
 */
function beginningPattern(value: string): RegExp | null {
  const chars = /\p{Cs}/u.test(value) ? [] : [...value].map(writings);
  if (chars.length <= BEGINNING_MIN) return null;
  const upTo = (from: number): string => chars.slice(from).reduceRight((rest, char) => `(?:${char}${rest})?`, "");
  const long = chars.length > WHOLE_WORD_BELOW ? `${chars.slice(0, WHOLE_WORD_BELOW).join("")}${upTo(WHOLE_WORD_BELOW)}${CUT}|` : "";
  return new RegExp(`${long}${WORD_START}${chars.slice(0, BEGINNING_MIN).join("")}${upTo(BEGINNING_MIN)}${CUT}`, "g");
}

const known = new Set<string>();
let pattern: RegExp | null = null;
/** One for each value, the longest value first. Together in one pattern, long ones would be too large for it. */
let beginnings: { of: string; pattern: RegExp }[] = [];

/** From now on `value` is taken out of everything PixelCheck says or writes. */
export function neverShow(value: string): void {
  if (known.has(value)) return;
  known.add(value);
  pattern = secretPattern(known);
  const start = beginningPattern(value);
  if (start) beginnings = [...beginnings, { of: value, pattern: start }].sort((a, b) => b.of.length - a.of.length);
}

/** `text` without the values given to {@link neverShow}, or the beginning of one where it was cut. */
export function withoutKnownSecrets(text: string): string {
  if (!pattern) return text;
  return beginnings.reduce((left, start) => left.replace(start.pattern, "[REDACTED]"), text.replace(pattern, "[REDACTED]"));
}

/** The name of a file that is there is no secret of a page, though `/home/test` has a password in it that is `test`. */
const isFile = (text: string): boolean => path.isAbsolute(text) && fs.existsSync(text);

/** `value` with {@link withoutKnownSecrets} applied to every text in it. */
export function withoutKnownSecretsDeep<T>(value: T): T {
  if (!pattern) return value;
  if (typeof value === "string") {
    const left = withoutKnownSecrets(value);
    return (left !== value && isFile(value) ? value : left) as T;
  }
  if (Array.isArray(value)) return value.map((v) => withoutKnownSecretsDeep<unknown>(v)) as T;
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutKnownSecrets(k), withoutKnownSecretsDeep<unknown>(v)])) as T;
}

/** The text of a reply without them. In one that is JSON only its texts are changed, so that it can still be read. */
export function replyWithoutKnownSecrets(text: string): string {
  const left = withoutKnownSecrets(text);
  if (left === text) return text;
  try {
    return JSON.stringify(withoutKnownSecretsDeep(JSON.parse(text) as unknown));
  } catch {
    return left;
  }
}

/** For tests: forget them. */
export function _forgetKnownSecretsForTests(): void {
  known.clear();
  pattern = null;
  beginnings = [];
}
