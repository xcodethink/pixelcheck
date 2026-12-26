/**
 * The secrets of a generated test: what was typed, or is in an address, and
 * must not be in a file that goes into a repository. The code reads each
 * from an environment variable, and the finished code is searched for them
 * once more before it is written.
 *
 * When in doubt a value is taken for a secret. That costs one variable to
 * set; the other mistake cannot be taken back.
 */
import { SAFE_FIELD_WORDS, SENSITIVE_FIELD_HINT } from "../../agent/dom-summary.js";
import { clipText } from "../error-text.js";
import { secretMask } from "../test-runner/secret-values.js";
import { isSensitiveParamName, looksLikeSecretValue, REDACTED, redactUrl } from "../url-redaction.js";
import { stringCode } from "./source-text.js";

/** A field as the page has it, read when it was filled. */
export interface FieldFacts {
  /** The decision the reply of a `fill` step is made with, too. */
  sensitive: boolean;
  /** What it is called: its attributes and its label. The page's words. */
  names: string[];
}

/** One variable the test reads, for the reply. */
export interface TestVariable {
  name: string;
  /** What to set it to, in words. */
  value: string;
}

/** A part of the code that came from the run. */
export interface CodeText {
  what: string;
  text: string;
  /** A selector or the path of an address: an ordinary word in it says nothing about a password. */
  place?: boolean;
}

/** The generated code would hold a secret, so there is none. */
export class NotWritableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotWritableError";
  }
}

const SECRET_NAME = new RegExp(`${SENSITIVE_FIELD_HINT}|one[-_]?time|verif[a-z]*[-_]?(?:code|number)|confirmation[-_]?code|digit[-_]?code|^cc-|iban`, "i");
const SAFE_WORDS = new RegExp(SAFE_FIELD_WORDS, "gi");

/** Whether what is typed into a field stays out of the code. A field nobody could look at counts as one. */
export function isSecretField(field: FieldFacts | undefined): boolean {
  return field === undefined || field.sensitive || field.names.some(isSecretName);
}

/** Whether a name, a label or a question asks for a secret. */
export function isSecretName(name: string): boolean {
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(SAFE_WORDS, "")
    .trim()
    .replace(/\s+/g, "_");
  return SECRET_NAME.test(words) || SECRET_NAME.test(words.replace(/_/g, ""));
}

/** 13 to 19 digits with the check digit of a payment card. */
function isCardNumber(value: string): boolean {
  const digits = value.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  const sum = [...digits].reverse().reduce((total, d, i) => {
    const n = Number(d) * (i % 2 === 1 ? 2 : 1);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return sum % 10 === 0;
}

/** Shorter values are not looked for elsewhere: they are in every text. */
const MIN_CHARS = 4;

/** Whether `value` could stand in the code by itself, being a word or a short number. */
function isOrdinaryText(value: string): boolean {
  return value.length < 6 || (value.length <= 12 && /^(?:[A-Z]?[a-z]+|[A-Z]+)$/.test(value));
}

/** A pattern for `value`. A short one counts only where it stands alone, as in {@link secretMask}. */
function anywhere(value: string): string {
  const pattern = value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  return value.length < 8 ? `(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])` : pattern;
}

/** A name for a variable out of any text: `user[pin]` becomes `TEST_USER_PIN`. */
function variableName(hint: string): string {
  const words = hint
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .slice(0, 40)
    .replace(/^_+|_+$/g, "")
    .replace(/^TEST_/, "");
  return `TEST_${words || "VALUE"}`;
}

/** What a selector calls its element: the last id, name or label in it, or else its last word. */
export function nameInSelector(selector: string): string {
  const named = [...selector.matchAll(/#([\w-]+)|\[\s*(?:id|name|type|autocomplete|placeholder|aria-label|data-test(?:-?id)?)\s*[*^$|~]?=\s*["']?([^"'\s][^"']*?)["']?\s*\]/gi)];
  const last = named.at(-1);
  return last?.[1] ?? last?.[2] ?? selector.match(/[A-Za-z]{2,}/g)?.at(-1) ?? "value";
}

type AddressPart = string | { value: string; hint: string; code: (variable: string) => string };

/** An address in parts: its text as written, and the secrets in it. */
function addressParts(address: string): AddressPart[] {
  if (!URL.canParse(address)) return [address];
  const url = new URL(address);
  const { username, password } = url;
  url.username = url.password = "";
  const shown = redactUrl(url.href).split(REDACTED);
  if (shown.length === 1 && username === "" && password === "") return [address];

  const encoded = (variable: string): string => `encodeURIComponent(${variable})`;
  const secret = (raw: string, hint: string, plus = false): AddressPart => {
    try {
      return { value: decodeURIComponent(plus ? raw.replace(/\+/g, " ") : raw), hint, code: encoded };
    } catch {
      return { value: raw, hint, code: (variable) => variable };
    }
  };
  // The parts between what was taken out are the address's own characters.
  const found = new RegExp(`^${shown.map((text) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("(.+?)")}$`, "s").exec(url.href);
  if (!found) throw new NotWritableError("An address holds a secret that could not be told apart from the rest of it.");
  const parts: AddressPart[] = [];
  shown.forEach((text, i) => {
    parts.push(text);
    if (i === shown.length - 1) return;
    const parameter = /([^?&#=/]+)=$/.exec(text)?.[1];
    parts.push(secret(found[i + 1]!, parameter ?? `${/([^/]+)\/$/.exec(text)?.[1] ?? "url"}_token`, parameter !== undefined));
  });
  if (username !== "" || password !== "") {
    const scheme = `${url.protocol}//`;
    parts[0] = (parts[0] as string).slice(scheme.length);
    parts.unshift(
      scheme,
      ...(username !== "" ? [secret(username, "url_user")] : []),
      ...(password !== "" ? [":", secret(password, "url_password")] : []),
      "@",
    );
  }
  return parts;
}

/** The secrets in an address, decoded: what {@link redactUrl} takes out of it. */
export function secretsInAddress(address: string): string[] {
  try {
    return addressParts(address).flatMap((part) => (typeof part === "object" ? [part.value] : []));
  } catch {
    return [];
  }
}

const inAddress = (hint: string, address: string): string => `${stringCode(hint)} in ${address}`;

/** The secrets of one test, the variables they are read from, and the search for them. */
export class TestSecrets {
  private readonly names = new Map<string, string>();
  /** Where each secret was given as one: that is what its variable is called after. */
  private readonly origins = new Map<string, { hint: string; what: string }>();
  private readonly list: TestVariable[] = [];
  private known: string[] = [];
  private masks: Record<"text" | "place", (text: string) => string> | undefined;

  /** `ofProject`: secrets of the environment and its `.env` files, which the run may have used. */
  constructor(private readonly ofProject: readonly string[]) {}

  /** Tell a secret of the run, before any code is asked for: from then on it is one wherever it stands. */
  add(value: string, hint: string, what: string): void {
    // Half a character fits in no variable, and in no address.
    if (value.length < MIN_CHARS || /\p{Cs}/u.test(value) || this.known.includes(value)) return;
    this.known.push(value);
    this.origins.set(value, { hint, what });
    this.masks = undefined;
  }

  /** The same for the secrets in an address. */
  addFrom(address: string, what: string): void {
    for (const part of addressParts(address)) if (typeof part === "object") this.add(part.value, part.hint, inAddress(part.hint, what));
  }

  get variables(): readonly TestVariable[] {
    return this.list;
  }

  /** Whether `text` is or holds a secret. In a `place` (see {@link CodeText}) an ordinary word is none. */
  isIn(text: string, place = false): boolean {
    if (looksLikeSecretValue(text) || isCardNumber(text) || (!place && this.ofProject.includes(text))) return true;
    // `AUTH_PROVIDER=google` does not make every text with that word one.
    const strong = this.ofProject.filter((value) => !isOrdinaryText(value));
    this.masks ??= { text: secretMask([...this.known, ...strong]), place: secretMask([...this.known.filter((value) => !isOrdinaryText(value)), ...strong]) };
    return this.masks[place ? "place" : "text"](text) !== text;
  }

  /** Whether a value of made-up data is a secret: by its name, unless it is only a word. */
  isNamedSecret(name: string, value: string): boolean {
    return !isOrdinaryText(value) && (isSensitiveParamName(name) || isSecretName(name) || /^(?:set-)?cookie$/i.test(name));
  }

  /** The code of a variable that holds `value`. `hint` names it, and `what` says in the reply what it is. */
  variable(value: string, hint: string, what: string): string {
    this.add(value, hint, what);
    const origin = this.origins.get(value) ?? { hint, what };
    // A name on the page can hold a secret, too.
    const base = variableName(this.isIn(origin.hint, true) ? "value" : origin.hint);
    // A short value, the digit of a code, is only the same one in the same field.
    const key = value.length < MIN_CHARS ? `${base} ${value}` : value;
    let name = this.names.get(key);
    if (name === undefined) {
      name = base;
      for (let n = 2; this.list.some((v) => v.name === name); n++) name = `${base}_${n}`;
      this.names.set(key, name);
      this.list.push({ name, value: origin.what });
    }
    return `process.env.${name} ?? ""`;
  }

  /** The code of a text: a string, or a variable when it is or holds a secret. */
  text(value: string, hint: string, what: string): string {
    return this.isIn(value) ? this.variable(value, hint, what) : stringCode(value);
  }

  /**
   * The code of an address, its secrets put back when the test runs.
   * `rest` writes the parts between them.
   */
  address(address: string, what: string, rest: (part: string) => string = stringCode): string {
    return addressParts(address)
      .filter((part) => part !== "")
      .map((part) => (typeof part === "string" ? rest(part) : part.code(this.variable(part.value, part.hint, inAddress(part.hint, what)))))
      .join(" + ");
  }

  /**
   * The code of a text with each secret of the run in it read from its
   * variable: as it is, or in an address encoded. `rest` writes the parts
   * between them. In a `place` (see {@link CodeText}) an ordinary word is left.
   */
  filledIn(text: string, rest: (part: string) => string, { place = false, inUrl = false } = {}): string {
    const values = new Map(this.known.filter((value) => !place || !isOrdinaryText(value)).map((value) => [inUrl ? encodeURIComponent(value) : value, value]));
    if (values.size === 0) return rest(text);
    const forms = [...values.keys()].sort((a, b) => b.length - a.length).map(anywhere);
    const parts = text.split(new RegExp(`(${forms.join("|")})`)).flatMap((part, i) => {
      if (part === "") return [];
      if (i % 2 === 0) return [{ code: rest(part), variable: false }];
      const variable = this.variable(values.get(part)!, "value", "a value of the run");
      return [{ code: inUrl ? `encodeURIComponent(${variable})` : variable, variable: !inUrl }];
    });
    if (parts.length === 0) return stringCode("");
    return parts.length === 1 ? parts[0]!.code : parts.map(({ code, variable }) => (variable ? `(${code})` : code)).join(" + ");
  }

  /**
   * Look for the secrets in the finished code, as they are and encoded for
   * a URL, in Base64 and in JSON. `texts` are the parts of it that came
   * from the run. Throws a {@link NotWritableError} that says where one is.
   *
   * A password that is an ordinary word is looked for in `texts` only, but
   * for places: the code has the word `test`, and a page its `#password`,
   * whatever the password is.
   */
  checkCode(code: string, texts: readonly CodeText[]): void {
    const strong = secretMask([...this.known, ...this.ofProject].filter((value) => !isOrdinaryText(value)));
    const words = secretMask(this.known.filter(isOrdinaryText));
    const at = texts.find(({ text, place }) => strong(text) !== text || (!place && words(text) !== text));
    if (at === undefined && strong(code) === code) return;
    throw new NotWritableError(
      `A secret (a password, a token or a card number) is also in ${at?.what ?? "the code"}, where it cannot be replaced by a variable.`,
    );
  }
}

/** A selector or a text of the caller, for a sentence. */
export function quoted(text: string): string {
  return stringCode(clipText(text, 60));
}
