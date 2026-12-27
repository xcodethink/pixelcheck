/**
 * The dialogs a page opens (`alert`, `confirm`, `prompt`, and the question
 * before leaving), and what `act` says about them.
 *
 * Unless a step says otherwise, each is answered as Playwright answers one
 * nobody listens for: a `beforeunload` dialog is accepted, so a navigation
 * the page asks about goes ahead, and every other dialog is dismissed. A
 * step can ask for the other answer (`on_dialog`). It holds for that step
 * only.
 *
 * The step a dialog came in says what was answered: a `confirm()` answered
 * with Cancel would otherwise read as a click that went through. The
 * dialog's message is page text, so it is a field of its own and never part
 * of PixelCheck's sentence.
 */
import type { Dialog, Page } from "playwright";

import { clipText } from "./error-text.js";
import { removableListeners } from "./removable-listeners.js";
import { redactText } from "./url-redaction.js";

/** What a step can say about the dialogs that open during it. */
export interface DialogAnswer {
  /** `accept`: OK, or Leave. `dismiss`: Cancel, or Stay. */
  on_dialog?: "accept" | "dismiss";
  /** What a `prompt()` is answered with when accepted. Without it, the text the page put in it. */
  prompt_text?: string;
}

/** One dialog, as a step's output lists it. */
export interface SeenDialog {
  /** `alert`, `confirm`, `prompt` or `beforeunload`. */
  type: string;
  /** What it said: page text. A `beforeunload` dialog has none. */
  message?: string;
  answer: "accepted" | "dismissed";
}

/** The dialogs of a stretch of time. */
export interface DialogReport {
  /** At most {@link DIALOGS_LISTED}. */
  dialogs: SeenDialog[];
  /** Says how many there were and how they were answered. */
  warning: string;
}

export interface DialogWatch {
  /** Answer dialogs as `step` says from now on. */
  answerFor(step: DialogAnswer): void;
  /** The dialogs since this was last called; undefined when there were none. */
  taken(opts?: { whileLoading?: boolean }): DialogReport | undefined;
  /** True when one has opened since {@link taken} was last called. */
  readonly any: boolean;
  /** Stop listening. The browser then answers dialogs itself, as it does by default. */
  stop(): void;
}

/** How many dialogs of one step are listed, and how much of each message. */
export const DIALOGS_LISTED = 5;
const MESSAGE_MAX_CHARS = 300;

/**
 * Answer the dialogs of `page` and of every tab beside it, and count them.
 * Listens to the browser context, so that a dialog a new tab opens at once
 * is seen; to `page` alone when it has none (a stand-in).
 */
export function watchDialogs(page: Page): DialogWatch {
  let how: DialogAnswer = {};
  let dialogs: SeenDialog[] = [];
  let byDefault = new Map<string, number>();
  let asAsked = new Map<string, number>();
  const count = (map: Map<string, number>, key: string): void => void map.set(key, (map.get(key) ?? 0) + 1);

  const onDialog = (dialog: Dialog): void => {
    const type = dialog.type();
    const accept = how.on_dialog === undefined ? type === "beforeunload" : how.on_dialog === "accept";
    count(how.on_dialog === undefined ? byDefault : asAsked, type);
    if (dialogs.length < DIALOGS_LISTED) {
      const message = typeof dialog.message === "function" ? clipText(redactText(dialog.message()), MESSAGE_MAX_CHARS) : "";
      dialogs.push({ type, ...(message ? { message } : {}), answer: accept ? "accepted" : "dismissed" });
    }
    const text = type === "prompt" ? (how.prompt_text ?? dialog.defaultValue()) : undefined;
    (accept ? dialog.accept(text) : dialog.dismiss()).catch(() => undefined);
  };
  const context = typeof page.context === "function" ? page.context() : undefined;
  const watched = [context, page].find((target) => typeof target?.on === "function");
  const listeners = watched && removableListeners(watched as Pick<Page, "on">);
  listeners?.on("dialog", onDialog);

  return {
    answerFor: ({ on_dialog, prompt_text }) => {
      how = { on_dialog, prompt_text };
    },
    get any() {
      return byDefault.size + asAsked.size > 0;
    },
    taken: (opts) => {
      const warning = [dialogWarning(byDefault, opts), askedWarning(asAsked, how)].filter(Boolean).join(" ");
      const seen = dialogs;
      dialogs = [];
      byDefault = new Map();
      asAsked = new Map();
      return warning ? { dialogs: seen, warning } : undefined;
    },
    stop: () => listeners?.removeAll(),
  };
}

/** "a confirm() dialog", "3 alert() dialogs". */
function howMany(kind: string, n: number): string {
  const name = kind === "beforeunload" ? kind : `${kind}()`;
  return n === 1 ? `${/^[aeiou]/.test(kind) ? "an" : "a"} ${name} dialog` : `${n} ${name} dialogs`;
}

/**
 * What a step says about the dialogs it did not say how to answer, by kind
 * (Playwright's `Dialog.type()`: alert, confirm, prompt or beforeunload);
 * undefined when there were none. `whileLoading` words it for dialogs that
 * opened before the first step.
 */
export function dialogWarning(
  counts: Map<string, number>,
  opts: { whileLoading?: boolean } = {},
): string | undefined {
  const sentences: string[] = [];
  for (const [kind, n] of counts) {
    if (n <= 0) continue;
    const it = n === 1 ? "it" : "them";
    const what = howMany(kind, n);
    if (kind === "beforeunload") {
      sentences.push(`The page asked before leaving (${what}); PixelCheck accepted ${it}, so the browser left the page.`);
    } else if (kind === "alert") {
      sentences.push(`The page opened ${what}; PixelCheck closed ${it}.`);
    } else if (kind === "confirm") {
      sentences.push(`The page opened ${what}; PixelCheck dismissed ${it}, which the page takes as Cancel.`);
    } else if (kind === "prompt") {
      sentences.push(
        `The page opened ${what}; PixelCheck dismissed ${it}, which the page takes as Cancel with nothing entered.`,
      );
    } else {
      sentences.push(`The page opened ${what}; PixelCheck dismissed ${it}.`);
    }
  }
  if (sentences.length === 0) return undefined;
  const said = opts.whileLoading ? sentences.map((t) => t.replace(/^The page /, "While the page loaded, it ")) : sentences;
  return said.join(" ");
}

/** The same for the dialogs of a step that said how to answer them. */
function askedWarning(counts: Map<string, number>, how: DialogAnswer): string | undefined {
  const accepted = how.on_dialog === "accept";
  const sentences = [...counts].map(([kind, n]) => {
    const verb = n === 1 ? "was" : "were";
    if (kind === "beforeunload") {
      return `The page asked before leaving (${howMany(kind, n)}), which ${verb} ${accepted ? "accepted, so the browser left it" : "dismissed, so the browser stayed on it"}, as on_dialog says.`;
    }
    const text = accepted && kind === "prompt" ? (how.prompt_text === undefined ? " with the text already in it" : " with prompt_text") : "";
    return `The page opened ${howMany(kind, n)}, which ${verb} ${accepted ? "accepted" : "dismissed"}${text}, as on_dialog says.`;
  });
  return sentences.length > 0 ? sentences.join(" ") : undefined;
}

/** What a step with `on_dialog` says when no dialog opened. */
export const NO_DIALOG_WARNING = "No dialog opened during this step, so on_dialog had nothing to answer.";
