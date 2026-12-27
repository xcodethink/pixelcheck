/**
 * Addresses, as a model may see them.
 *
 * The browser opens a scenario's URL as written, and the page it lands on
 * often keeps the query: a preview token, a magic link, a value filled from
 * the operator's environment. The model needs to know where it is, not the
 * credential. Every URL written into a prompt goes through
 * {@link urlForModel}, and every text that may quote one (a goal, a failed
 * step's error) through {@link textForModel}.
 *
 * On top of what `redactUrl` removes, a value a scenario filled from an
 * environment variable is removed under any parameter name and in a path.
 * The scheme and host stay: a scenario may fill those too, and they say
 * which site this is.
 */

import { secretForms } from "./har-scrub.js";
import { readInterpolatedEnvKeys } from "./scenario.js";
import { REDACTED, redactText, redactUrl } from "./url-redaction.js";

/** A shorter value would blank unrelated text; reports use the same limit. */
const MIN_VALUE_LENGTH = 8;

/** The scheme and authority of an absolute URL. */
const ORIGIN = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>`/?#]*/gi;

/** The spellings the browser gives a value inside a path, a query and a fragment. */
function browserForms(value: string): string[] {
  try {
    const { pathname, search, hash } = new URL(`http://h/${value}?${value}#${value}`);
    return [pathname.slice(1), search.slice(1), hash.slice(1)];
  } catch {
    return [];
  }
}

/** Every spelling of the environment values scenarios have filled, longest first. */
function filledValueForms(): string[] {
  const values: string[] = [];
  for (const key of readInterpolatedEnvKeys()) {
    // A value that is itself an address counts from after its host.
    const value = (process.env[key] ?? "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "");
    if (value.length >= MIN_VALUE_LENGTH) values.push(value);
  }
  const forms = new Set([...secretForms(values), ...values.flatMap(browserForms)]);
  return [...forms].filter((f) => f.length >= MIN_VALUE_LENGTH).sort((a, b) => b.length - a.length);
}

/** Replace the filled values in `text`, but not inside a URL's scheme and host. */
function maskFilledValues(text: string): string {
  const forms = filledValueForms();
  if (forms.length === 0) return text;
  const mask = (part: string): string => forms.reduce((out, form) => out.replaceAll(form, REDACTED), part);
  let out = "";
  let from = 0;
  for (const origin of text.matchAll(ORIGIN)) {
    out += mask(text.slice(from, origin.index)) + origin[0];
    from = origin.index + origin[0].length;
  }
  return out + mask(text.slice(from));
}

/** `url` with its credentials replaced by `[redacted]`, for a prompt. */
export function urlForModel(url: string): string {
  return maskFilledValues(redactUrl(url));
}

/** Text that may quote URLs, with their credentials replaced, for a prompt. */
export function textForModel(text: string): string {
  return maskFilledValues(redactText(text));
}

/**
 * The address to open for a visit a model wrote. A model that wants to go
 * back to the start can only write the address it was shown, `[redacted]`
 * included; that one opens the real start URL. Any other is used as written.
 */
export function visitFromModel(url: string, startUrl: string | undefined): string {
  if (startUrl === undefined || url === startUrl) return url;
  const written = url.replace(/%5Bredacted%5D/gi, REDACTED);
  return written.includes(REDACTED) && written === urlForModel(startUrl) ? startUrl : url;
}
