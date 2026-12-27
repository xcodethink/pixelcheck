/**
 * Remove credentials from the network log (HAR) an audit keeps.
 *
 * Every audit unit records its traffic to `network.har` in the unit's report
 * folder. Playwright's `minimal` HAR mode leaves out the HAR `cookies` arrays
 * but keeps request and response headers and request bodies, so a scenario
 * that signs in used to leave the password (as typed in a JSON body, or
 * form-encoded), the `Cookie` and `Set-Cookie` headers and any
 * `Authorization` header in a file written under the project's `reports/`.
 *
 * Playwright writes the HAR itself when the browser context closes, so the
 * wrapper records it under a temporary name and {@link scrubHarFile} writes
 * the scrubbed copy to `network.har` and deletes the original. When the
 * original cannot be read or parsed it is deleted anyway: an unscrubbed HAR
 * is never kept.
 *
 * What is removed:
 *   - the `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization`
 *     headers, and the contents of the HAR `cookies` arrays;
 *   - the value of any other header whose name marks it as a credential
 *     (`X-API-Key`, `X-Auth-Token`, `X-Session-Id`, `X-CSRF-Token`, ...);
 *   - credentials in the request URL and its `queryString`, the redirect URL
 *     and the `Referer`, `Location` and `Content-Location` headers, by the
 *     rules every other address PixelCheck reports follows
 *     (`url-redaction.ts`);
 *   - in a form-encoded, multipart or JSON request body, and in a JSON
 *     response body, the value of every field whose name marks it as a
 *     credential (`password`, `access_token`, `otp`, ...) or whose value has
 *     the shape of one;
 *   - every known secret value (the run's redaction patterns, which include
 *     the values of the environment variables scenarios read), anywhere in
 *     the file, as typed, URL-encoded, form-encoded and JSON-escaped.
 *
 * Other response bodies (HTML, scripts, text) get only the last of these:
 * they are the page itself, which is what a HAR is for.
 */

import * as fs from "node:fs";
import { randomBytes } from "node:crypto";

import { redact } from "./secrets.js";
import {
  REDACTED,
  isSensitiveParamName,
  looksLikeSecretValue,
  redactParams,
  redactUrl,
} from "./url-redaction.js";

/** Headers whose whole value is a credential. Compared lower-cased. */
export const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
]);

/**
 * True for a header that carries a credential under a name of its own
 * choosing: anything a parameter of that name would be redacted for, plus
 * `api-key`, `auth` and `session` anywhere in the name.
 */
function isCredentialHeader(name: string): boolean {
  return isSensitiveParamName(name) || /api[-_]?key|auth|session/i.test(name);
}

/** Headers whose value is an address. Compared lower-cased. */
const URL_HEADERS: ReadonlySet<string> = new Set([
  "referer",
  "location",
  "content-location",
]);

/**
 * Past this size the file is not read: a string that long cannot be held in
 * memory reliably. The HAR is dropped instead of kept unscrubbed.
 */
export const MAX_HAR_BYTES = 256 * 1024 * 1024;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The forms a secret takes on the wire: as typed, `encodeURIComponent`,
 * form-encoded (`+` for a space, `%21` for `!`) and escaped inside a JSON
 * string. Longest first, so a longer form is replaced before a shorter one
 * it contains.
 */
export function secretForms(secrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret));
    forms.add(new URLSearchParams({ v: secret }).toString().slice(2));
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...forms].filter((f) => f !== "").sort((a, b) => b.length - a.length);
}

/**
 * Redact an address that may be relative, as `Location` often is
 * (`/reset?token=...`). Relative forms are resolved against a placeholder
 * origin for the check and returned relative.
 */
function redactAddress(value: string): string {
  if (value === "" || /^[a-z][a-z0-9+.-]*:/i.test(value)) return redactUrl(value);
  const base = "http://relative.invalid";
  const prefix = value.startsWith("//") ? "http:" : value.startsWith("/") ? base : `${base}/`;
  const out = redactUrl(prefix + value);
  return out.startsWith(prefix) ? out.slice(prefix.length) : out;
}

function scrubHeaders(headers: unknown): unknown {
  if (!Array.isArray(headers)) return headers;
  const kept: unknown[] = [];
  for (const header of headers) {
    if (!isObject(header) || typeof header.name !== "string") {
      kept.push(header);
      continue;
    }
    const name = header.name.toLowerCase();
    if (CREDENTIAL_HEADERS.has(name)) continue;
    if (typeof header.value !== "string" || header.value === "") {
      kept.push(header);
    } else if (URL_HEADERS.has(name)) {
      kept.push({ ...header, value: redactAddress(header.value) });
    } else if (isCredentialHeader(header.name)) {
      kept.push({ ...header, value: REDACTED });
    } else {
      kept.push(header);
    }
  }
  return kept;
}

/**
 * The HAR `queryString` repeats the URL's query, decoded. It is rebuilt from
 * the redacted URL so the two agree; when the URL does not parse, each entry
 * is judged by its name and value instead.
 */
function scrubQueryString(queryString: unknown, redactedUrl: string): unknown {
  if (!Array.isArray(queryString)) return queryString;
  try {
    return [...new URL(redactedUrl).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return queryString.map(scrubParam);
  }
}

function isSensitiveField(name: string, value: string): boolean {
  return isSensitiveParamName(name) || looksLikeSecretValue(value);
}

function scrubParam(param: unknown): unknown {
  if (!isObject(param) || typeof param.name !== "string") return param;
  if (looksLikeSecretValue(param.name)) return { ...param, name: REDACTED, value: "" };
  if (typeof param.value !== "string" || param.value === "") return param;
  return isSensitiveField(param.name, param.value) ? { ...param, value: REDACTED } : param;
}

/**
 * Redact credential fields in a JSON body. Returns the text unchanged when
 * it does not parse or holds nothing to redact, so its formatting survives.
 */
function scrubJsonBody(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  let changed = false;
  // Everything under a credential-named key: every non-empty string and
  // every number becomes the marker, at any depth, so a list of tokens or a
  // `password: { old, new }` object is covered too. Keys, booleans and null
  // stay, so the log still shows the shape of the request.
  const redactAll = (value: unknown, depth: number): unknown => {
    if (depth > 64) {
      changed = true;
      return REDACTED;
    }
    if (Array.isArray(value)) return value.map((v) => redactAll(v, depth + 1));
    if (isObject(value)) {
      const out: JsonObject = Object.create(null) as JsonObject;
      for (const [key, v] of Object.entries(value)) out[key] = redactAll(v, depth + 1);
      return out;
    }
    if ((typeof value === "string" && value !== "") || typeof value === "number") {
      changed = true;
      return REDACTED;
    }
    return value;
  };
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > 64) {
      // Not looked into, so not kept either.
      changed = true;
      return REDACTED;
    }
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    if (isObject(value)) {
      // A null-prototype object, so a `__proto__` key in the body stays an
      // ordinary key.
      const out: JsonObject = Object.create(null) as JsonObject;
      for (const [key, v] of Object.entries(value)) {
        out[key] = isSensitiveParamName(key) ? redactAll(v, depth + 1) : walk(v, depth + 1);
      }
      return out;
    }
    if (typeof value === "string" && looksLikeSecretValue(value)) {
      changed = true;
      return REDACTED;
    }
    return value;
  };
  const out = walk(parsed, 0);
  return changed ? JSON.stringify(out) : text;
}

/**
 * Redact credential fields in a `multipart/form-data` body. A part with a
 * `filename` is a file upload and is left alone.
 */
function scrubMultipartBody(text: string): string {
  return text.replace(
    /(Content-Disposition:([^\r\n]*)\r?\n(?:[^\r\n]+\r?\n)*\r?\n)([^\r\n]*)/gi,
    (match, head: string, disposition: string, value: string) => {
      const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
      if (name === undefined || /\bfilename\*?=/i.test(disposition) || value === "") return match;
      return isSensitiveField(name, value) ? `${head}${REDACTED}` : match;
    },
  );
}

function scrubPostData(postData: unknown): unknown {
  if (!isObject(postData)) return postData;
  const mime = typeof postData.mimeType === "string" ? postData.mimeType.toLowerCase() : "";
  const out: JsonObject = { ...postData };
  if (typeof postData.text === "string") {
    if (mime.includes("application/x-www-form-urlencoded")) out.text = redactParams(postData.text);
    else if (mime.includes("multipart/form-data")) out.text = scrubMultipartBody(postData.text);
    else if (mime.includes("json")) out.text = scrubJsonBody(postData.text);
  }
  if (Array.isArray(postData.params)) out.params = postData.params.map(scrubParam);
  return out;
}

/** A JSON response body gets the same field rule as a JSON request body. */
function scrubResponseContent(content: JsonObject): JsonObject {
  const mime = typeof content.mimeType === "string" ? content.mimeType.toLowerCase() : "";
  if (!mime.includes("json") || content.encoding === "base64" || typeof content.text !== "string") {
    return content;
  }
  const text = scrubJsonBody(content.text);
  return text === content.text ? content : { ...content, text };
}

function scrubEntry(entry: unknown): unknown {
  if (!isObject(entry)) return entry;
  const out: JsonObject = { ...entry };
  if (isObject(entry.request)) {
    const request: JsonObject = { ...entry.request };
    if (typeof request.url === "string") {
      const url = redactUrl(request.url);
      request.url = url;
      if ("queryString" in request) {
        request.queryString = scrubQueryString(request.queryString, url);
      }
    }
    if ("headers" in request) request.headers = scrubHeaders(request.headers);
    if (Array.isArray(request.cookies)) request.cookies = [];
    if ("postData" in request) request.postData = scrubPostData(request.postData);
    out.request = request;
  }
  if (isObject(entry.response)) {
    const response: JsonObject = { ...entry.response };
    if ("headers" in response) response.headers = scrubHeaders(response.headers);
    if (Array.isArray(response.cookies)) response.cookies = [];
    if (typeof response.redirectURL === "string") {
      response.redirectURL = redactAddress(response.redirectURL);
    }
    if (isObject(response.content)) response.content = scrubResponseContent(response.content);
    out.response = response;
  }
  return out;
}

/**
 * Replace every known secret, in each of its forms, in every string of the
 * HAR. A response body stored as base64 is skipped: its bytes are not text.
 */
function redactKnownValues(value: unknown, forms: string[]): unknown {
  if (typeof value === "string") return redact(value, forms);
  if (Array.isArray(value)) return value.map((v) => redactKnownValues(v, forms));
  if (isObject(value)) {
    const base64Text = value.encoding === "base64" && typeof value.text === "string";
    const out: JsonObject = Object.create(null) as JsonObject;
    for (const [key, v] of Object.entries(value)) {
      out[key] = base64Text && key === "text" ? v : redactKnownValues(v, forms);
    }
    return out;
  }
  return value;
}

/**
 * Return a scrubbed copy of a parsed HAR. Throws when the value is not a HAR
 * (no `log.entries` array).
 */
export function scrubHar(har: unknown, secrets: readonly string[] = []): unknown {
  if (!isObject(har) || !isObject(har.log) || !Array.isArray(har.log.entries)) {
    throw new Error("not a HAR file: log.entries is missing");
  }
  const structural = { ...har, log: { ...har.log, entries: har.log.entries.map(scrubEntry) } };
  const forms = secretForms(secrets);
  return forms.length > 0 ? redactKnownValues(structural, forms) : structural;
}

export type ScrubHarFileResult =
  | { status: "written" }
  | { status: "missing" }
  | { status: "dropped"; reason: string };

function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort; the caller reports the drop either way.
  }
}

/**
 * Scrub the HAR Playwright wrote at `rawPath` into `finalPath` (created
 * 0600, replaced atomically), then delete `rawPath`.
 *
 * - `written`: the scrubbed HAR is at `finalPath`.
 * - `missing`: there was nothing at `rawPath` (nothing was recorded, or a
 *   concurrent close already scrubbed it).
 * - `dropped`: the raw file could not be read, parsed or scrubbed; it has
 *   been deleted and nothing was written.
 *
 * Never throws.
 */
export function scrubHarFile(
  rawPath: string,
  finalPath: string,
  secrets: readonly string[] = [],
): ScrubHarFileResult {
  let text: string;
  try {
    const size = fs.statSync(rawPath).size;
    if (size > MAX_HAR_BYTES) {
      removeQuietly(rawPath);
      return { status: "dropped", reason: `${size} bytes is over the ${MAX_HAR_BYTES}-byte limit` };
    }
    text = fs.readFileSync(rawPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    removeQuietly(rawPath);
    return { status: "dropped", reason: err instanceof Error ? err.message : String(err) };
  }

  const tmp = `${finalPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const scrubbed = scrubHar(JSON.parse(text), secrets);
    fs.writeFileSync(tmp, JSON.stringify(scrubbed), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, finalPath);
  } catch (err) {
    removeQuietly(tmp);
    removeQuietly(rawPath);
    return { status: "dropped", reason: err instanceof Error ? err.message : String(err) };
  }
  removeQuietly(rawPath);
  return { status: "written" };
}
