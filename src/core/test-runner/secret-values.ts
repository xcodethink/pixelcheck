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

import { secretPattern } from "../known-secrets.js";
import { PRIVATE_ENV_KEYS } from "../private-env.js";
import { DEFAULT_SENSITIVE_KEY_PATTERNS, isSensitiveKey } from "../secrets.js";
import { isSensitiveParamName, looksLikeSecretValue, redactText } from "../url-redaction.js";

/** Shorter values are not looked for: they are in every text. */
const MIN_CHARS = 4;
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

/** A function that takes `values` out of a text, in every form of {@link secretPattern}, and what has the shape of a secret. */
export function secretMask(values: readonly string[]): (text: string) => string {
  const known = secretPattern(values);
  return (text) => redactText(known ? text.replace(known, "[REDACTED]") : text);
}
