/**
 * The project's secrets, taken out of what is said about a test run.
 *
 * Tests sign in with passwords and pay with test cards that come from the
 * environment, and Playwright quotes what a page showed. A variable is taken
 * for a secret by its name, or by its value when that has the shape of a
 * token. Values written in the test files themselves are not known here.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import dotenv from "dotenv";

import { PRIVATE_ENV_KEYS } from "../private-env.js";
import { DEFAULT_SENSITIVE_KEY_PATTERNS, isSensitiveKey } from "../secrets.js";
import { isSensitiveParamName, looksLikeSecretValue, redactText } from "../url-redaction.js";

/** Shorter values are not looked for: they are in every text. */
const MIN_CHARS = 4;
/** A value shorter than this counts only where it stands alone, so the password `test` leaves `tests/e2e` readable. */
const WHOLE_WORD_BELOW = 8;
/** `AUTH_URL=http://localhost:3000`: an address with nothing in it but the site. */
const PLAIN_SITE = /^https?:\/\/[^/@?#]+\/?$/i;

function isSecret(name: string, value: string): boolean {
  if (value.length < MIN_CHARS || PLAIN_SITE.test(value)) return false;
  return (
    PRIVATE_ENV_KEYS.has(name.toUpperCase()) ||
    isSensitiveParamName(name) ||
    isSensitiveKey(name, DEFAULT_SENSITIVE_KEY_PATTERNS) ||
    looksLikeSecretValue(value)
  );
}

/** The secrets in `env` and in the project's `.env` files, `.env.test` and the like included. */
export function secretValues(projectDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const sources: Array<Record<string, string | undefined>> = [env];
  for (const name of fs.readdirSync(projectDir)) {
    if (!/^\.env(\.|$)/.test(name)) continue;
    try {
      sources.push(dotenv.parse(fs.readFileSync(path.join(projectDir, name))));
    } catch {
      // A folder, or not readable: the tests cannot read it either.
    }
  }
  return [...new Set(sources.flatMap((s) => Object.entries(s)).flatMap(([name, value]) => (value && isSecret(name, value) ? [value] : [])))];
}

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

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** A function that takes `values` out of a text, as they are and encoded for a URL, in Base64 and in JSON. */
export function secretMask(values: readonly string[]): (text: string) => string {
  const patterns = values.flatMap((value) => {
    const inUrl = encodeURIComponent(value);
    const forms = [
      value,
      inUrl,
      inUrl.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()),
      inUrl.replace(/%20/g, "+"),
      JSON.stringify(value).slice(1, -1),
    ].map((form) => (form.length < WHOLE_WORD_BELOW ? `(?<![A-Za-z0-9])${escaped(form)}(?![A-Za-z0-9])` : escaped(form)));
    return [...forms, ...base64Forms(value).filter((form) => form.length >= WHOLE_WORD_BELOW).map(escaped)];
  });
  // The longest first: a value can be the start of another.
  const all = [...new Set(patterns)].sort((a, b) => b.length - a.length);
  const known = all.length > 0 ? new RegExp(all.join("|"), "g") : null;
  return (text) => redactText(known ? text.replace(known, "[REDACTED]") : text);
}
