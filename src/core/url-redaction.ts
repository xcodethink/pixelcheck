/**
 * Redact credentials from URLs before they reach a model, a report or a log.
 *
 * Links on a page and the addresses a page loads routinely carry live
 * credentials: password-reset and magic-login tokens, OAuth codes and
 * implicit-flow access tokens in the fragment, pre-signed storage URLs
 * (`X-Amz-Signature`, `X-Goog-Signature`, Azure `sig`), API keys pasted into
 * a query string, and `user:pass@` in the authority. Any of them handed to a
 * model is a credential the model provider, the transcript and every log
 * downstream now hold.
 *
 * What is removed:
 *   - `user:pass@` in the authority, always.
 *   - The value of a query or fragment parameter whose name is sensitive,
 *     compared lower-cased with `-`, `_` and `.` removed: an exact name from
 *     {@link SENSITIVE_PARAM_NAMES} or a few more (`pass`, `pin`, `hash`,
 *     `magic`, `invite`, `SAMLResponse`…), or a name containing one of
 *     {@link SENSITIVE_PARAM_PARTS} or a few more (`api-key`, `access-key`,
 *     `private_key`, `auth_code`…). The name stays so a reader can still
 *     tell what the link does.
 *   - A token-shaped path segment (16 or more letters, digits, `-` or `_`,
 *     with a digit) right after a segment naming a reset, confirmation,
 *     verification, invitation, magic-link or unsubscribe link.
 *   - `code`, only on an OAuth-looking URL (a path with `callback`, `oauth`
 *     or `authorize`, or a `state` parameter beside it), so a country or
 *     discount code elsewhere is left alone.
 *   - Azure SAS `se` and `sp` along with `sig`.
 *   - Any parameter value or path segment that has the shape of a credential
 *     whatever it is called: a JWT, an AWS access key id, GitHub, Slack,
 *     Stripe and Anthropic key prefixes.
 *   - Any value of the user's password store that PixelCheck has typed
 *     (known-secrets.ts), wherever it is and however it is encoded.
 *
 * Parameters that are not redacted keep their original bytes: the query is
 * edited in place, not re-serialised.
 *
 * Runs in Node only. Code that runs inside the page (`page.evaluate`) cannot
 * import it; such code returns raw URLs and the Node side redacts them.
 */
import { withoutKnownSecrets } from "./known-secrets.js";

export const REDACTED = "[redacted]";

/** Parameter names whose value is always a credential (compared lower-cased). */
export const SENSITIVE_PARAM_NAMES: ReadonlySet<string> = new Set([
  "token",
  "access_token",
  "id_token",
  "refresh_token",
  "auth",
  "authorization",
  "key",
  "api_key",
  "apikey",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "pwd",
  "session",
  "sessionid",
  "sid",
  "jwt",
  "ticket",
  "otp",
  "sig",
  "signature",
  "state",
  "nonce",
]);

/** A parameter name containing any of these (lower-cased) is a credential. */
export const SENSITIVE_PARAM_PARTS: readonly string[] = [
  "token",
  "secret",
  "passw",
  "signature",
  "credential",
  "x-amz-",
  "x-goog-",
  "csrf",
  "xsrf",
  "bearer",
];

/**
 * Values that are credentials by their shape, whatever the parameter is
 * called. Each is matched anywhere in the decoded value.
 */
const SECRET_VALUE_SHAPES: readonly RegExp[] = [
  // JWT: base64url header starting {"  ->  eyJ, then two more dot-separated parts.
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/,
  // AWS access key id.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  // GitHub tokens.
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  // Slack tokens.
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  // Stripe live secret and restricted keys.
  /\b(?:sk|rk)_live_[A-Za-z0-9]{10,}/,
  // Anthropic keys.
  /\bsk-ant-[A-Za-z0-9_-]{10,}/,
];

/**
 * More names whose value is a credential, compared like the names above but
 * kept apart so the exported lists stay as they were: login and sign-up
 * codes, one-time and magic-link tokens, SAML and OAuth 1 exchanges.
 */
const MORE_SENSITIVE_NAMES: readonly string[] = [
  "pass",
  "passcode",
  "pin",
  "hash",
  "magic",
  "invite",
  "assertion",
  "samlrequest",
  "samlresponse",
  "oauth_verifier",
];

/**
 * More parts that make a name a credential wherever they stand, compared
 * with separators removed: `api-key`, `access.key`, `private_key`,
 * `auth_code`, `verification_code`.
 */
const MORE_SENSITIVE_PARTS: readonly string[] = [
  "apikey",
  "accesskey",
  "privatekey",
  "authcode",
  "verificationcode",
];

/** A name lower-cased with `-`, `_` and `.` removed, so `api-key`, `api_key` and `API.Key` compare alike. */
function squash(name: string): string {
  return name.toLowerCase().replace(/[-_.]/g, "");
}

const SQUASHED_NAMES: ReadonlySet<string> = new Set([...SENSITIVE_PARAM_NAMES, ...MORE_SENSITIVE_NAMES].map(squash));
const SQUASHED_PARTS: readonly string[] = [...SENSITIVE_PARAM_PARTS, ...MORE_SENSITIVE_PARTS].map(squash);

/** True when a parameter name marks its value as a credential. */
export function isSensitiveParamName(name: string): boolean {
  const squashed = squash(name);
  if (SQUASHED_NAMES.has(squashed)) return true;
  return SQUASHED_PARTS.some((part) => squashed.includes(part));
}

/** Words a persona credential's name can end in when it names the account. */
const ACCOUNT_NAME_WORDS: ReadonlySet<string> = new Set([
  "account",
  "address",
  "email",
  "handle",
  "id",
  "login",
  "mail",
  "mobile",
  "name",
  "phone",
  "user",
  "username",
]);

/** Words in a persona credential's name that make it secret, wherever they stand. */
const SECRET_CREDENTIAL_WORDS: ReadonlySet<string> = new Set([
  "2fa",
  "answer",
  "auth",
  "backup",
  "card",
  "code",
  "cookie",
  "cvc",
  "cvv",
  "hotp",
  "jwt",
  "key",
  "mfa",
  "mnemonic",
  "otp",
  "pin",
  "pw",
  "pwd",
  "recovery",
  "seed",
  "session",
  "sid",
  "totp",
]);

/**
 * The words of a name: split at `_`, `-`, `.` and the like, and at case
 * changes, an acronym being one word (`userAPIKey` is user, api, key).
 */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/**
 * True when a persona test credential's value is a secret. Every value in
 * `test_credentials` is one unless its name ends in a word for the account
 * (`google_account`, `username`, `email`, `account_id`) and no word in it
 * makes it secret (`user_pw`, `session_id`, `userAPIKey`, `otp_code`). A
 * name nobody foresaw is taken as secret, which costs only that a model
 * sees its placeholder.
 */
export function isSecretCredentialName(name: string): boolean {
  if (isSensitiveParamName(name)) return true;
  const words = nameWords(name);
  if (words.some((w) => SECRET_CREDENTIAL_WORDS.has(w) || w.startsWith("pass"))) return true;
  const last = words[words.length - 1];
  return last === undefined || !ACCOUNT_NAME_WORDS.has(last);
}

/** True when a value looks like a credential by its shape alone. */
export function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE_SHAPES.some((shape) => shape.test(value));
}

function decodeComponent(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/** The values the reader of an address has already, decoded. */
type Known = ReadonlySet<string>;

const NOTHING_KNOWN: Known = new Set();

/** The path segments and the parameters' values in an address someone wrote. */
function valuesIn(address: string): Known {
  const pieces = address.split(/[/?#&]/);
  return new Set(pieces.flatMap((piece) => [piece, piece.slice(piece.indexOf("=") + 1)]).map(decodeComponent));
}

interface ParamPart {
  raw: string;
  name: string;
  hasValue: boolean;
  value: string;
}

function splitParams(raw: string): ParamPart[] {
  return raw.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq === -1) {
      return { raw: part, name: decodeComponent(part), hasValue: false, value: "" };
    }
    return {
      raw: part,
      name: decodeComponent(part.slice(0, eq)),
      hasValue: true,
      value: decodeComponent(part.slice(eq + 1)),
    };
  });
}

/**
 * Redact a `k=v&k2=v2` string (a query without its `?`, or a fragment
 * without its `#`). `oauthPath` says whether the URL's path looks like an
 * OAuth endpoint, which makes `code` sensitive.
 */
function redactParamString(raw: string, oauthPath: boolean, siblingNames: Set<string>, known: Known = NOTHING_KNOWN): string {
  const parts = splitParams(raw);
  const names = new Set([...siblingNames, ...parts.map((p) => p.name.toLowerCase())]);
  const codeIsSecret = oauthPath || names.has("state");
  const azureSas = names.has("sig");
  return parts
    .map((p) => {
      // A credential where the name would be: a bare token with no `=`, or
      // one whose base64 padding `=` was read as the separator.
      if (looksLikeSecretValue(p.name)) return known.has(decodeComponent(p.raw)) ? p.raw : REDACTED;
      if (!p.hasValue || p.value === "" || known.has(p.value)) return p.raw;
      const lower = p.name.toLowerCase();
      const sensitive =
        isSensitiveParamName(p.name) ||
        (lower === "code" && codeIsSecret) ||
        (azureSas && (lower === "se" || lower === "sp")) ||
        looksLikeSecretValue(p.value);
      if (!sensitive) return p.raw;
      const eq = p.raw.indexOf("=");
      return `${p.raw.slice(0, eq)}=${REDACTED}`;
    })
    .join("&");
}

/**
 * Redact a standalone `k=v&k2=v2` string, such as a form-encoded request
 * body, by the same rules as a query string. Parameters that are not
 * redacted keep their original bytes. Never throws.
 */
export function redactParams(raw: string): string {
  return raw === "" ? raw : redactParamString(raw, false, new Set());
}

/** True when a path (or a hash route) looks like an OAuth endpoint. */
function isOauthPath(path: string): boolean {
  return /callback|oauth|authorize/i.test(path);
}

/**
 * Letters in a path segment that say the next segment is a one-time token:
 * `/reset/<token>`, `/password-reset/<token>`, `/verify-email/<token>`,
 * `/invite/<token>`, `/magic-link/<token>`, `/unsubscribe/<token>`,
 * `/passwordReset/<token>`, `/forgotpassword/<token>`.
 *
 * They count anywhere in the segment and in any case, so words written
 * together or in mixed case (`emailverification`, `PASSWord`) are caught.
 * `preset` is the common word that holds `reset` and is let through: a
 * `reset` after a `p` that begins a word (at the start of the segment,
 * after a character that is not a letter, or a capital `P`) is not
 * counted, so `/presets/<id>` and `/userPresets/<id>` keep their id while
 * `/appReset/<token>` and `/setupreset/<token>` do not. Not caught: capitals
 * written together, `SETUPRESET`, which reads as a preset. Another word that
 * holds them (`unconfirmed`) hides a token-shaped segment after it, which
 * only takes an id out of the report.
 */
const NAMES_ONE_TIME_LINK = /confirm|verif|activat|invit|magic|token|unsubscribe|passw/i;

/** Whether a segment names a one-time link (see NAMES_ONE_TIME_LINK). */
function namesOneTimeLink(segment: string): boolean {
  if (NAMES_ONE_TIME_LINK.test(segment)) return true;
  for (const m of segment.matchAll(/reset/gi)) {
    const p = segment[m.index - 1];
    const before = segment[m.index - 2];
    const preset = p === "P" || (p === "p" && (before === undefined || !/[A-Za-z]/.test(before)));
    if (!preset) return true;
  }
  return false;
}

/**
 * A `:line` or `:line:column` suffix, as a stack frame or a console
 * message's location puts after the address of a script.
 */
const LINE_SUFFIX = /(?::\d+){1,2}$/;

/**
 * A segment long and random enough to be a token: 16 or more letters,
 * digits, `-` or `_`, with at least one digit. A slug of words (`my-first-post`)
 * has no digit; a short id (`42`) is too short.
 */
const TOKEN_SHAPE = /^(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}$/;

/**
 * Replace each `/`-separated segment that has the shape of a credential,
 * and a token-shaped segment that follows a segment naming a reset,
 * confirmation, invitation or similar one-time link. Elsewhere such a
 * segment is left alone: a commit hash or an order id is not a secret.
 */
function redactPathSegments(path: string, known: Known): string {
  const segments = path.split("/");
  return segments
    .map((segment, i) => {
      if (!segment) return segment;
      // The last segment of a script's address in a stack frame or a
      // console location carries `:line:column`; the token is before it.
      const suffix = i === segments.length - 1 ? (LINE_SUFFIX.exec(segment)?.[0] ?? "") : "";
      const bare = suffix ? segment.slice(0, -suffix.length) : segment;
      const decoded = decodeComponent(bare);
      if (known.has(decoded)) return segment;
      if (looksLikeSecretValue(decoded)) return REDACTED + suffix;
      const before = i > 0 ? decodeComponent(segments[i - 1]!) : "";
      return before && namesOneTimeLink(before) && TOKEN_SHAPE.test(decoded) ? REDACTED + suffix : segment;
    })
    .join("/");
}

/**
 * Redact a fragment (without `#`). Its forms:
 *   - a route, then `?` and parameters: `#/callback?code=1`, `#login?next=2`,
 *     `#!/a?b=3`, `#?token=4`. The route is whatever comes before the first
 *     `?`, slash or not, as long as it holds no `=`. Its segments are judged
 *     by shape, the rest as a parameter list, and a route that looks like an
 *     OAuth callback makes `code` sensitive;
 *   - a parameter list with no route: `#access_token=1&state=2`;
 *   - a route or anchor alone: `#/reset/<token>`, `#install`, judged by
 *     shape segment by segment.
 */
function redactFragment(raw: string, oauthPath: boolean, queryNames: Set<string>, known: Known): string {
  if (raw === "") return raw;
  const q = raw.indexOf("?");
  if (q !== -1 && !raw.slice(0, q).includes("=")) {
    const route = raw.slice(0, q);
    const routeIsOauth = oauthPath || isOauthPath(route);
    return `${redactPathSegments(route, known)}?${redactParamString(raw.slice(q + 1), routeIsOauth, queryNames, known)}`;
  }
  if (raw.includes("=")) return redactParamString(raw, oauthPath, queryNames, known);
  return redactPathSegments(raw, known);
}

function queryNamesOf(search: string): Set<string> {
  if (!search) return new Set();
  return new Set(splitParams(search).map((p) => p.name.toLowerCase()));
}

/**
 * Return `input` with credentials removed. A string that does not parse as
 * an absolute URL gets only the value-shape check, applied to the whole
 * string. `givenBy`, an address the reader wrote, keeps the values it holds:
 * they are no news to the reader, and an address without them would not
 * open the same page. Never throws.
 */
export function redactUrl(input: string, givenBy?: string): string {
  const known = givenBy ? valuesIn(givenBy) : NOTHING_KNOWN;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return redactShapes(input);
  }

  // Removed only where the scheme has an authority; a no-op elsewhere.
  url.username = "";
  url.password = "";

  // `https://host/path` and `myapp://callback` have an authority and a
  // path of segments; `mailto:`, `javascript:` and `about:blank` do not.
  const hierarchical = url.href.startsWith(`${url.protocol}//`);
  const oauthPath = hierarchical && isOauthPath(url.pathname);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  const rawFragment = url.hash.startsWith("#") ? url.hash.slice(1) : "";
  const queryNames = queryNamesOf(rawQuery);

  const head = hierarchical ? `${url.protocol}//${url.host}` : url.protocol;
  const path = hierarchical ? redactPathSegments(url.pathname, known) : redactShapes(url.pathname);
  const query = rawQuery ? redactParamString(rawQuery, oauthPath, new Set(), known) : "";
  const fragment = redactFragment(rawFragment, oauthPath, queryNames, known);

  // Rebuilt by hand: assigning `url.search` would re-encode the brackets of
  // the marker and normalise the parameters that were left alone.
  return withoutKnownSecrets(head + path + (url.search ? `?${query}` : "") + (url.hash ? `#${fragment}` : ""));
}

/**
 * An absolute URL in running text: a scheme, `//`, then up to whitespace or a
 * quote. A page chooses the text, so the scheme's length is bounded: without
 * that, the time taken grows with the square of the text's length.
 */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]{0,100}:\/\/[^\s"'<>`]+/gi;

/** The punctuation at the end of `text` that ends a sentence rather than the URL before it, and the mark of a cut. The marker's own bracket belongs to the URL. */
function trailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && ".,;:!?)]}…".includes(text[end - 1]!) && !text.endsWith(REDACTED, end)) end--;
  return text.slice(end);
}

/** What says that a text was cut. */
const CUT = /…|\.\.\./;

/**
 * The start of a URL that was cut in its authority, after a colon with no
 * port behind it: that is the beginning of a password, whose `@` is gone
 * with the rest. An IPv6 address has its colons in brackets.
 */
const CUT_IN_PASSWORD = /^([a-z][a-z0-9+.-]*:\/\/)(?:\[[^\]/?#]*\]|[^:[/?#]*):(?!\d{1,5}$)[^/?#]+$/i;

/**
 * Return free text (a log line, a popup's body text) with credentials
 * removed: every absolute URL in it goes through {@link redactUrl}, and
 * credential-shaped values anywhere else are replaced. A URL that carries
 * nothing to remove is left exactly as written, and punctuation that ends
 * the sentence is not treated as part of the URL. A URL cut short, which
 * ends with "…" or "...", is judged by what is left of it. Never throws.
 */
export function redactText(text: string): string {
  if (!text) return text;
  const withUrls = text.replace(URL_IN_TEXT, (match) => {
    const trail = trailingPunctuation(match);
    // `user:pass@` is taken out as written (up to the last `@` of the authority).
    const withoutLogin = (url: string): string => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
    const cutAt = trail.search(CUT);
    if (cutAt !== -1) {
      // A password can itself end with what would end a sentence.
      const cut = CUT_IN_PASSWORD.exec(withoutLogin(match.slice(0, match.length - trail.length + cutAt)));
      if (cut) return cut[1]! + REDACTED + trail.slice(cutAt);
    }
    const candidate = withoutLogin(trail ? match.slice(0, -trail.length) : match);
    // redactUrl re-serialises the scheme, host and an empty path; keep the
    // original bytes unless a parameter or path segment was redacted.
    const redacted = redactUrl(candidate);
    return (redacted.includes(REDACTED) ? redacted : candidate) + trail;
  });
  return redactShapes(withUrls);
}

/** Replace every credential-shaped run in free text. */
function redactShapes(text: string): string {
  let out = withoutKnownSecrets(text);
  for (const shape of SECRET_VALUE_SHAPES) {
    out = out.replace(new RegExp(shape.source, "g"), REDACTED);
  }
  return out;
}
