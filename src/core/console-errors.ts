/**
 * Console errors, uncaught page errors and failed requests, kept within
 * limits as they arrive.
 *
 * A page in an error loop (a component that fails on every render) logs
 * thousands of errors a second. Kept in full, one `see` replied with about
 * 5 MB and a 15-second `act` with about 90 MB, and the server's memory grew
 * by more than a gigabyte. So:
 *
 *   - the first {@link CONSOLE_ERRORS_KEPT} distinct errors are kept; a
 *     repeat of one already kept, and anything after the limit, is only
 *     counted;
 *   - each kept entry's text and location are cut to
 *     {@link CONSOLE_ERROR_MAX_CHARS} characters, marked with "…";
 *   - the count covers every error, kept or not. The primitives report it
 *     as `console.errors_count`, so a reply with fewer `errors` than
 *     `errors_count` says that some were left out.
 *
 * Every kept entry passes through {@link redactConsoleError} first, as
 * before.
 */

import { redactConsoleError } from "./console-redaction.js";
import type { ConsoleError } from "./types.js";

/** How many distinct errors are kept. */
export const CONSOLE_ERRORS_KEPT = 50;

/** How long a kept entry's text and location may be. */
export const CONSOLE_ERROR_MAX_CHARS = 1000;

function clip(text: string): string {
  if (text.length <= CONSOLE_ERROR_MAX_CHARS) return text;
  // Do not leave half of a surrogate pair at the cut.
  const code = text.charCodeAt(CONSOLE_ERROR_MAX_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? CONSOLE_ERROR_MAX_CHARS - 1 : CONSOLE_ERROR_MAX_CHARS;
  return `${text.slice(0, end)}…`;
}

/** Keeps errors within the limits above and counts all of them. */
export class ConsoleErrorLog {
  /** The kept entries, in arrival order. Callers may hold this array: it fills in place. */
  readonly entries: ConsoleError[] = [];
  private readonly seen = new Set<string>();
  private total = 0;

  /** Every error added, kept or not. */
  get count(): number {
    return this.total;
  }

  add(entry: ConsoleError): void {
    this.total++;
    if (this.entries.length >= CONSOLE_ERRORS_KEPT) return;
    // A repeat is recognised by its own text, before redaction; only a
    // kept entry is redacted, so a flood costs one lookup per error.
    const key = [
      entry.type,
      entry.text.slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
      (entry.location ?? "").slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
    ].join("\u0000");
    if (this.seen.has(key)) return;
    this.seen.add(key);
    // Redact the whole text, then cut it: a cut first could leave part of
    // a credential that no longer matches the redaction patterns.
    const redacted = redactConsoleError(entry);
    this.entries.push({
      ...redacted,
      text: clip(redacted.text),
      ...(redacted.location === undefined ? {} : { location: clip(redacted.location) }),
    });
  }
}

const logs = new WeakMap<ConsoleError[], ConsoleErrorLog>();

/** A log whose `entries` array {@link consoleErrorCount} can look up. */
export function newConsoleErrorLog(): ConsoleErrorLog {
  const log = new ConsoleErrorLog();
  logs.set(log.entries, log);
  return log;
}

/**
 * How many errors arrived while `list` was being filled, kept or not. For a
 * list that no log fills, its length.
 */
export function consoleErrorCount(list: ConsoleError[]): number {
  return logs.get(list)?.count ?? list.length;
}
