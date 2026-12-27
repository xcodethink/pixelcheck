/**
 * Acting on an element when the selector may match several: on the first
 * one, and with a word about the others.
 */
import { endsWithCall } from "./call-scope.js";

/**
 * How many elements Playwright found when it refused a strict call, read
 * from its error ("page.click: Error: strict mode violation: ... resolved
 * to 3 elements"); null for any other error. Only the first line is read:
 * the call log below it quotes the selector, which may contain anything.
 */
export function strictViolationCount(err: unknown): number | null {
  if (!(err instanceof Error)) return null;
  const first = err.message.split("\n", 1)[0] ?? "";
  const m = /^\S+: Error: strict mode violation: .* resolved to (\d+) elements/.exec(first);
  if (!m) return null;
  return Math.max(2, Number(m[1]));
}

/**
 * The least time the call on the first match gets after a strict refusal,
 * in ms. The elements are there by then, so it is usually immediate; this
 * keeps a refusal that came at the end of the timeout from leaving it none.
 */
const FIRST_MATCH_MIN_MS = 1000;

/** What an action gets passed on to Playwright. */
export interface ActionLimits {
  timeout: number;
  strict?: boolean;
  signal?: AbortSignal;
}

/**
 * Run an action in Playwright's strict mode, which refuses when the
 * selector matches more than one element at the moment it acts; then run it
 * on the first match, as a call that is not strict does, and report how
 * many there were. A count taken outside the call cannot tell the elements
 * there when it acted from those that appeared while it waited or that the
 * action itself added. Returns 1 when the strict call went through.
 */
export async function actOnFirstMatch(
  timeout: number,
  run: (opts: ActionLimits) => Promise<unknown>,
): Promise<number> {
  const given = endsWithCall();
  const deadline = Date.now() + timeout;
  let matched: number | null;
  try {
    await run({ ...given, timeout, strict: true });
    return 1;
  } catch (err) {
    matched = strictViolationCount(err);
    if (matched === null) throw err;
  }
  await run({ ...given, timeout: timeout === 0 ? 0 : Math.max(FIRST_MATCH_MIN_MS, deadline - Date.now()) });
  return matched;
}

export function severalMatched(matched: number, done: string): string {
  return `The selector matched ${matched} elements; only the first one was ${done}.`;
}
