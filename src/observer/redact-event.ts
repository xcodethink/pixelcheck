/**
 * Remove secrets from an agent event before anything outside the unit sees
 * it.
 *
 * With `--observe`, a unit's events go to `events.ndjson` in the run folder,
 * to the dashboard's clients and to the log. An event repeats what the unit
 * did in words: the instruction, the error a step failed with, the address
 * that did not open. Any of these can hold a password that was typed or a
 * token in an address. The runner passes each event through here where the
 * unit's bus meets the run's, so every subscriber gets the same redacted
 * copy; the unit itself keeps the original.
 */

import type { AgentEvent } from "../agent/events.js";
import { secretForms } from "../core/har-scrub.js";
import { redact } from "../core/secrets.js";
import { redactText } from "../core/url-redaction.js";

/** Bytes of an image, not text: no secret to find, and long to search. */
const BINARY_KEYS: ReadonlySet<string> = new Set(["screenshot_base64"]);

/** The forms the network log is searched for, and Base64. */
function eventSecretForms(secrets: readonly string[]): string[] {
  const forms = new Set(secretForms(secrets));
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(Buffer.from(secret).toString("base64"));
    forms.add(Buffer.from(secret).toString("base64url"));
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * A copy of `event` in which every string of its data has each of `secrets`
 * replaced, as typed, URL-encoded, form-encoded, JSON-escaped and in Base64,
 * and credentials in addresses removed (see `redactText`).
 */
export function redactEvent(event: AgentEvent, secrets: readonly string[]): AgentEvent {
  const forms = eventSecretForms(secrets);
  const clean = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") {
      return key !== undefined && BINARY_KEYS.has(key) ? value : redactText(redact(value, forms));
    }
    if (Array.isArray(value)) return value.map((v) => clean(v));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
    }
    return value;
  };
  return { ...event, data: clean(event.data) as Record<string, unknown> };
}
