/**
 * Address patterns with wildcards, read as Playwright's `page.route` reads
 * them: `*` is any text without a slash, `**` any text, `{a,b}` one of the
 * alternatives, `\` takes the next character as it is, and `?` is a question
 * mark. The pattern must cover the whole address.
 *
 * Playwright turns a pattern into a regular expression. With several
 * wildcards, an address made for it can keep such an expression busy for
 * minutes, and here the page chooses the addresses. So a pattern is run as a
 * list of steps instead, all the places it can be at once, and the time
 * grows with the length of the address only.
 */

const MAX_PATTERN = 500;
/** Alternatives a pattern may stand for, all its `{…}` multiplied out. */
const MAX_ALTERNATIVES = 50;
/** An address longer than this matches no pattern: no server takes one. */
const MAX_URL = 16_384;

export class UrlGlobError extends Error {}

type Step =
  | { char: string }
  /** Any one character. */
  | { any: "one" }
  /** Any number of characters, or of characters other than a slash. */
  | { any: "text" | "segment" }
  /** Go on after the next `skip` steps, or do them. */
  | { skip: number };

/** Whether an address matches `pattern`. Throws {@link UrlGlobError} for a pattern that can match none. */
export function urlGlob(pattern: string): (url: string) => boolean {
  if (pattern === "") throw new UrlGlobError("is empty");
  if (pattern.length > MAX_PATTERN) throw new UrlGlobError(`is longer than ${MAX_PATTERN} characters`);
  const programs = alternatives(pattern).map((p) => compile(normalOrigin(p, pattern)));
  return (url) => url.length <= MAX_URL && programs.some((steps) => run(steps, url));
}

/** `pattern` with each `{a,b}` written out. A backslash and the character after it stay together. */
function alternatives(pattern: string): string[] {
  let done = [""];
  let group: string[] | undefined;
  const add = (text: string): void => {
    if (group) group[group.length - 1] += text;
    else done = done.map((d) => d + text);
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) add(c + pattern[++i]!);
    else if (c === "{") {
      if (group) throw new UrlGlobError("has a { inside another");
      group = [""];
    } else if (c === "}") {
      if (!group) throw new UrlGlobError("has an unmatched }");
      const options: string[] = group;
      if (done.length * options.length > MAX_ALTERNATIVES) throw new UrlGlobError("has too many alternatives in { }");
      done = done.flatMap((d) => options.map((o) => d + o));
      group = undefined;
    } else if (c === "," && group) group.push("");
    else add(c);
  }
  if (group) throw new UrlGlobError("has an unmatched {");
  return done;
}

/**
 * The scheme and host of a pattern as addresses have them: in lower case,
 * without the scheme's own port, and with a slash after them. `written` is
 * what the caller wrote, for the message.
 */
function normalOrigin(pattern: string, written: string): string {
  if (pattern.startsWith("*")) return pattern;
  const [, scheme, host, rest] = /^([^/]*:\/\/)([^/?]*)(.*)$/s.exec(pattern) ?? [];
  if (scheme === undefined || host === undefined || rest === undefined) {
    const guess = /^[\w.-]+:\d+/.test(written) ? `http://${written}` : `**/${written.replace(/^\/+/, "")}`;
    throw new UrlGlobError(`matches no address: it must start with ** or http://. Write ${JSON.stringify(guess)}`);
  }
  if (/^wss?:/i.test(scheme)) throw new UrlGlobError("is a WebSocket address, and WebSockets are not simulated");
  const path = rest.startsWith("/") ? rest : `/${rest}`;
  if (/[*\\]/.test(scheme + host)) return (scheme + host).toLowerCase() + path;
  try {
    return new URL(scheme + host).origin + path;
  } catch {
    throw new UrlGlobError("is not an address");
  }
}

/** Characters an address holds percent-encoded; half of a pair of code units has no such form. */
const ENCODED = /[ "<>\u0080-\u{d7ff}\u{e000}-\u{10ffff}]/u;

function compile(pattern: string): Step[] {
  const steps: Step[] = [];
  const literal = (text: string): void => {
    for (const char of ENCODED.test(text) ? encodeURIComponent(text) : text) steps.push({ char });
  };
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "\\" && i + 1 < chars.length) literal(chars[++i]!);
    else if (chars[i] !== "*") literal(chars[i]!);
    else {
      const before = chars[i - 1];
      const first = i;
      while (chars[i + 1] === "*") i++;
      if (i === first) steps.push({ any: "segment" });
      else if (chars[i + 1] !== "/") steps.push({ any: "text" });
      else {
        // `a/**/b` is also `a/b`.
        if (before === "/") steps.push({ skip: 3 }, { any: "one" });
        steps.push({ any: "text" }, { char: "/" });
        i++;
      }
    }
  }
  return steps;
}

function run(steps: readonly Step[], text: string): boolean {
  /** For each step, the position it was last reached at, so none is listed twice. */
  const reachedAt = new Int32Array(steps.length + 1).fill(-1);
  const reach = (at: number, step: number, list: number[]): void => {
    if (reachedAt[step] === at) return;
    reachedAt[step] = at;
    list.push(step);
    const s = steps[step];
    if (!s) return;
    if ("skip" in s) {
      reach(at, step + 1, list);
      reach(at, step + 1 + s.skip, list);
    } else if ("any" in s && s.any !== "one") reach(at, step + 1, list);
  };
  let places: number[] = [];
  reach(0, 0, places);
  for (let i = 0; i < text.length; i++) {
    const next: number[] = [];
    for (const place of places) {
      const s = steps[place];
      if (!s || "skip" in s) continue;
      if ("char" in s) {
        if (s.char === text[i]) reach(i + 1, place + 1, next);
      } else if (s.any === "one") reach(i + 1, place + 1, next);
      else if (s.any === "text" || text[i] !== "/") reach(i + 1, place, next);
    }
    if (next.length === 0) return false;
    places = next;
  }
  return reachedAt[steps.length] === text.length;
}
