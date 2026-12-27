/**
 * Any text as TypeScript source. What a page or a caller wrote is data in
 * the generated code: a string, a pattern, or a string inside a comment,
 * each on one line and closed where it began.
 */

/**
 * Characters that end a line, cannot be seen, or make the text around them
 * read in another order: control and format characters, separators, and
 * every space but the ordinary one.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}|\p{Cs}/gu;

/** Each of them as `\uXXXX`, which strings and patterns both read. */
function visible(text: string): string {
  return text.replace(UNSEEN, (char) => Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
}

/** `text` as a string literal. */
export function stringCode(text: string): string {
  return visible(JSON.stringify(text));
}

/** The source of a pattern that matches `text` itself, `/` included. */
export function patternOf(text: string): string {
  return visible(text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"));
}

/** The same with the numbers left open, but for those that are also in one of `given`. */
export function numbersOpen(text: string, given: readonly string[]): string {
  const known = new Set(given.flatMap((t) => t.match(/\d+/g) ?? []));
  return text
    .split(/(\d+)/)
    .map((part, i) => (i % 2 === 1 && !known.has(part) ? "\\d+" : patternOf(part)))
    .join("");
}

/** What an object literal takes as a key. */
function keyCode(key: string): string {
  // Only in brackets is this a key like any other.
  if (key === "__proto__") return '["__proto__"]';
  return /^[A-Za-z_$][\w$]*$/.test(key) ? key : stringCode(key);
}

/** An object literal of `[key, code]` pairs. */
export function objectCode(entries: ReadonlyArray<readonly [string, string]>): string {
  return entries.length === 0 ? "{}" : `{ ${entries.map(([key, code]) => `${keyCode(key)}: ${code}`).join(", ")} }`;
}
