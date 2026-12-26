/**
 * Whether an action that ran out of time may have taken effect.
 *
 * Playwright waits for the page to confirm a click, a fill, a key, a choice,
 * a drop or an upload. A page
 * that stops answering while it handles one (a slow script behind an order
 * button) lets the time run out although the click arrived. Told to try
 * again, a caller would order twice. So a timeout is told apart by the call
 * log Playwright keeps, which says how far the action got: whether it was
 * still looking for the element, waiting for it to become usable, or had
 * already sent the action to the page.
 *
 * Only whole lines of the log count. Others quote the page's elements.
 */
import type { PageNotAnsweringError } from "./page-read-limit.js";

/** The `error_code` of a step whose action may have taken effect although it failed. */
export const TIMEOUT_MAYBE_APPLIED = "timeout_maybe_applied";

/** A key sent to the page itself, not to an element, that the page did not confirm in time. */
export class UnconfirmedKeyError extends Error {
  constructor(
    cause: PageNotAnsweringError,
    readonly limitMs: number,
  ) {
    super(cause.message, { cause });
    this.name = "UnconfirmedKeyError";
  }
}

/** One line of the call log, which starts with "- ", and with "3 × " when it stands for several. */
function logged(line: string): RegExp {
  return new RegExp(`^\\s*- (?:\\d+ × )?${line}\\s*$`, "m");
}

const ATTEMPT = logged("(?:attempting|retrying) [\\w ]+ action");
/** Of a drag, the drop: pressing the button on what is dragged changes nothing yet. */
const POINTER_SENT = logged("performing (?:\\w+|move and up) action");
const POINTER_BLOCKED = /^\s*- .* intercepts pointer events\s*$/m;
/** Playwright fills in the same turn of the page in which it finds the field usable. */
const FILL_SENT = logged("waiting for element to be visible, enabled and editable");
const NOT_USABLE = logged("element is .*");
/** And chooses options in the turn in which it finds the list usable and the options there. */
const SELECT_SENT = logged("waiting for element to be visible and enabled");
const NOT_SELECTABLE = logged("(?:element is .*|did not find some options|option being selected is not enabled)");
/** Files are handed over once the field is found. */
const UPLOAD_SENT = /^\s*- locator resolved to .*\s*$/m;
const KEY_SENT = /^\s*- elementHandle\.press\(/m;

/** What comes after the last line that `pattern` matches; all of `text` when none does. */
function afterLast(text: string, pattern: RegExp): string {
  let rest = text;
  for (let m = pattern.exec(rest); m; m = pattern.exec(rest)) rest = rest.slice(m.index + m[0].length);
  return rest;
}

/** True when the time ran out after the action was sent to the page, or may have been. */
export function sentBeforeTimeout(err: unknown): boolean {
  if (err instanceof UnconfirmedKeyError) return true;
  if (!(err instanceof Error)) return false;
  // eslint-disable-next-line no-control-regex
  const text = err.message.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const at = text.search(/^\s*Call log:\s*$/m);
  if (at === -1 || !/^\w+\.\w+: Timeout \d+ms exceeded/.test(text)) return false;
  const log = text.slice(at);
  if (KEY_SENT.test(log)) return true;
  // Each attempt starts over; only the last one can have been cut short.
  const last = afterLast(log, ATTEMPT);
  if (POINTER_SENT.test(last)) return !POINTER_BLOCKED.test(afterLast(last, POINTER_SENT));
  const call = text.slice(0, text.indexOf(":"));
  if (call === "fileChooser.setFiles") return true;
  if (call === "page.setInputFiles") return UPLOAD_SENT.test(log);
  if (call === "page.selectOption") return SELECT_SENT.test(last) && !NOT_SELECTABLE.test(afterLast(last, SELECT_SENT));
  return FILL_SENT.test(last) && !NOT_USABLE.test(afterLast(last, FILL_SENT));
}
