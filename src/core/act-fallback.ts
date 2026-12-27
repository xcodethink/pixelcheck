/**
 * When a natural-language step's main path fails, may another way be tried?
 *
 * The other ways (a rewritten instruction, a click on a selector, computer
 * use) do the action again. If the first attempt already did it and failed
 * only afterwards, that sends a form twice. So they run only when the error
 * proves that nothing was done yet, and a click stands in for the
 * instruction only when a click is what the instruction asks for.
 *
 * Both checks list what is known to be safe and take everything else as
 * unsafe: the cost of a missing entry is a step reported as failed, not an
 * action done twice or a step reported done that was not.
 */

/**
 * Errors that mean the action was never started: the element is not there or
 * not shown, or the component is not running.
 */
const NOTHING_DONE = [
  /\bcould not find an element\b/i,
  /\bdoes not resolve in the current page\b/i,
  /\belement (?:is |was )?not (?:found|visible)\b/i,
  /\bno (?:matching )?element (?:found|matched|matches)\b/i,
  /\buninitialized\b/i,
  /\bnot (?:initialized|installed)\b/i,
];

/**
 * Words that take the proof back, whatever else the error says: time ran
 * out, the page moved on, or the connection was lost, each of which can
 * happen after the action.
 */
const MAY_BE_DONE = /time(?:d )?[ -]?out|navigat|closed|disconnect|detached|destroyed|crash|cancel/i;

/** Whether `err`, thrown by the main path, proves that it did nothing to the page. */
export function provesNothingDone(err: unknown): boolean {
  if (!(err instanceof Error) || MAY_BE_DONE.test(`${err.name} ${err.message}`)) return false;
  return NOTHING_DONE.some((text) => text.test(err.message));
}

/**
 * The step stopped because its action may already have taken effect. The
 * message starts with the code, so that whoever reads the report, a program
 * included, can tell this failure from one where nothing happened.
 */
export class ActMaybeAppliedError extends Error {
  readonly code = "timeout_maybe_applied";

  constructor(cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      "timeout_maybe_applied: the action may already have taken effect, so it was not tried another way. " +
        `Look at the page before doing it again. Cause: ${why}`,
      { cause },
    );
    this.name = "ActMaybeAppliedError";
  }
}

/** The verbs that a click on an element carries out. */
export type ClickVerb = "click" | "tap" | "press" | "open" | "choose" | "check";

const STARTS_WITH_CLICK_VERB = /^(click|tap|press|open|choose|check)\b/i;

/** "Press Enter" is for the keyboard. */
const PRESSES_A_KEY =
  /^press\s+(?:the\s+)?(?:enter|return|tab|esc(?:ape)?|space(?:bar)?|backspace|delete|insert|home|end|page\s?(?:up|down)|(?:arrow|up|down|left|right)\b|f\d{1,2}|ctrl|control|cmd|command|meta|shift|alt|option)\b/i;

/** "Click the box and type hello": the click is only the first half. */
const ASKS_FOR_MORE =
  /(?:\band\b|\bthen\b|[,;])\s*(?:then\s+)?(?:type|fill|enter|write|input|set|select|choose|pick|check|uncheck|click|tap|press|open|close|scroll|hover|drag|upload|submit|wait|search)\b/i;

/**
 * The click verb an instruction starts with, when one click is all it asks
 * for. English only: an instruction in another language is left to the
 * layers that read it.
 */
export function clickVerb(instruction: string): ClickVerb | undefined {
  const text = instruction.trim();
  const verb = STARTS_WITH_CLICK_VERB.exec(text)?.[1]?.toLowerCase() as ClickVerb | undefined;
  if (!verb || PRESSES_A_KEY.test(text) || ASKS_FOR_MORE.test(text)) return undefined;
  return verb;
}
