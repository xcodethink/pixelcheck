/**
 * Reading the result of a Stagehand v3 `act()` call.
 *
 * Stagehand reports an action it could not perform (no matching element, an
 * instruction that makes no sense on the page) by resolving with
 * `{ success: false, message, actions }`, not by throwing. Code that only
 * catches errors therefore records those steps as passed.
 */

/**
 * Thrown when Stagehand ran and reported that it could not perform the
 * action. Callers must not hand this to a retry or fallback that performs the
 * action again: some of the reported actions may already have run (a click,
 * a submitted form).
 */
export class StagehandActFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StagehandActFailedError";
  }
}

/**
 * If `result` is a Stagehand act result with `success: false`, return a
 * one-line explanation for the step's error field; otherwise `undefined`.
 *
 * The explanation carries Stagehand's own message and the method and selector
 * of each action that ran. It leaves out action arguments and the
 * instruction, because either can hold text that was typed into the page,
 * passwords included.
 */
export function stagehandActFailure(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as { success?: unknown; message?: unknown; actions?: unknown };
  if (r.success !== false) return undefined;

  const reason =
    typeof r.message === "string" && r.message.trim()
      ? r.message.trim().replace(/\.+$/, "")
      : "no reason given";

  const ran = (Array.isArray(r.actions) ? r.actions : [])
    .map((a) => {
      if (!a || typeof a !== "object") return "";
      const { method, selector } = a as { method?: unknown; selector?: unknown };
      return [method, selector]
        .filter((part): part is string => typeof part === "string" && part !== "")
        .join(" ");
    })
    .filter((s) => s !== "");

  const tail =
    ran.length > 0
      ? ` ${ran.length} action(s) ran before it stopped: ${ran.join("; ")}.`
      : " Stagehand reported no actions run.";
  return `Stagehand could not perform the action: ${reason}.${tail}`;
}
