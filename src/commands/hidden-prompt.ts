/** Questions at the terminal whose answers are not shown while they are typed. */
import * as readline from "node:readline";
import { Writable } from "node:stream";

/** The user pressed Ctrl+C or Ctrl+D. */
export class PromptEndedError extends Error {
  constructor() {
    super("Stopped.");
    this.name = "PromptEndedError";
  }
}

export interface Prompt {
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  close(): void;
}

/**
 * One reader for all questions, so that the terminal shows nothing in
 * between either, and what is typed ahead is not lost.
 */
export function openPrompt(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Prompt {
  let shown = false;
  const screen = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (shown) output.write(chunk);
      done();
    },
  });
  // Without a history the answers cannot be brought back with the arrow keys.
  const lines = readline.createInterface({ input, output: screen, terminal: true, historySize: 0 });
  let end: ((err: Error) => void) | undefined;
  let ended = false;
  lines.on("SIGINT", () => lines.close());
  lines.on("close", () => {
    ended = true;
    end?.(new PromptEndedError());
  });
  const put = async (question: string, hidden: boolean): Promise<string> => {
    if (ended) throw new PromptEndedError();
    if (hidden) output.write(question);
    shown = !hidden;
    try {
      return await new Promise<string>((resolve, reject) => {
        end = reject;
        lines.question(hidden ? "" : question, resolve);
      });
    } finally {
      end = undefined;
      shown = false;
      if (hidden || ended) output.write("\n");
    }
  };
  return {
    ask: (question) => put(question, false),
    askHidden: (question) => put(question, true),
    close: () => lines.close(),
  };
}
