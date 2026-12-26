/**
 * Whether a run loads the handler files that `custom` steps name.
 *
 * A handler is a program: it runs in the PixelCheck process with everything
 * the user's account can do, and the network guard does not cover it. A
 * scenario file copied from somewhere else could name one, so a run loads
 * none unless it was told to (`--allow-custom-handlers`, or
 * `allowCustomHandlers` in a program).
 */
import type { Scenario } from "./types.js";

const HOW_TO_ALLOW =
  "If you trust it, run again with --allow-custom-handlers (in a program: runAudit({ allowCustomHandlers: true })).";

/** A `custom` step in a run that does not allow them, or one the agent's model wrote. */
export class CustomHandlerRefusedError extends Error {
  constructor(handler: string, origin: "scenario" | "model") {
    super(
      `Custom handler ${handler} was not loaded: ` +
        (origin === "model"
          ? "only a scenario file can name one."
          : `it is code that would run on this machine, and this run does not allow that. ${HOW_TO_ALLOW}`),
    );
    this.name = "CustomHandlerRefusedError";
  }
}

/** What a run that does not allow handlers says of a scenario that names some, if it does. An autonomous one does not run its steps. */
export function handlersNotLoaded(scenario: Pick<Scenario, "name" | "steps" | "mode">): string | undefined {
  if (scenario.mode === "autonomous") return undefined;
  const files = [...new Set((scenario.steps ?? []).flatMap((s) => (s.type === "custom" ? [s.handler] : [])))];
  if (files.length === 0) return undefined;
  return (
    `The scenario "${scenario.name}" has steps that run code of its own (${files.join(", ")}). ` +
    `This run does not allow that, so the code was not loaded and those steps failed. ${HOW_TO_ALLOW}`
  );
}
