/**
 * Ending the MCP server when its client is gone.
 *
 * The server used to end only when nothing kept its process alive. A client
 * that went away during a call was noticed when that call had finished, and
 * a client that was killed while something else held its end of the pipe
 * was never noticed. Each call closed its own browser, so this only took
 * long; a browser that stays open between calls would keep the process, and
 * itself, alive for good.
 *
 * Now the server stops when its client closes stdin, when its parent
 * process is gone, and on a stop signal (signal-exit.ts). Stopping cancels
 * the calls in flight, closes what outlives a call, and leaves as soon as
 * that is done, or when the time it has for it is over. At exit every
 * browser still running is killed.
 */

import { deleteLastAtExit } from "../core/delete-at-exit.js";
import { getLogger } from "../core/logger.js";
import { browserTempDirs } from "../core/temp-dir.js";

const log = getLogger("mcp.shutdown");

/** How long the server takes at most to end once its client is gone. */
export const CLIENT_GONE_LIMIT_MS = 800;

/** How long the browser of a session gets to close by itself when the server ends. Less than a signal allows in all. */
export const SESSION_CLOSE_GRACE_MS = 200;

/** How often the parent process is looked at. */
const PARENT_POLL_MS = 2_000;

/** End the process: the browsers first, then the folders they were using. */
export function exitServer(code: number): void {
  deleteLastAtExit(browserTempDirs());
  process.exit(code);
}

/**
 * Resolves when what was written to stdout has been handed to the system. A
 * client that closed only its sending side still reads the replies it has
 * been sent, and `process.exit()` would cut a long one off.
 */
function stdoutFlushed(): Promise<void> {
  if (process.stdout.writableLength === 0) return Promise.resolve();
  return new Promise((resolve) => process.stdout.write("", () => resolve()));
}

export interface ShutdownOptions {
  exit?: (code: number) => void;
  flushed?: () => Promise<void>;
}

/** What is still running, and what to do about it when the server ends. */
export class Shutdown {
  private readonly calls = new Set<Promise<unknown>>();
  private readonly stoppers: Array<() => Promise<unknown> | void> = [];
  private stopped: Promise<void> | undefined;
  private leaving = false;
  private readonly exit: (code: number) => void;
  private readonly flushed: () => Promise<void>;

  constructor(opts: ShutdownOptions = {}) {
    this.exit = opts.exit ?? exitServer;
    this.flushed = opts.flushed ?? stdoutFlushed;
  }

  /** True once the server has begun to stop: start nothing new. */
  get stopping(): boolean {
    return this.stopped !== undefined;
  }

  /** Add something to do when the server stops: cancel the calls, close a browser. */
  onStop(stopper: () => Promise<unknown> | void): void {
    this.stoppers.push(stopper);
  }

  /** Count `call` as running until it settles. Returns it unchanged. */
  track<T>(call: Promise<T>): Promise<T> {
    this.calls.add(call);
    const done = (): void => {
      this.calls.delete(call);
    };
    call.then(done, done);
    return call;
  }

  /**
   * Stop: run every `onStop` function, once, and resolve when all of them
   * and every tracked call have settled. Never rejects.
   */
  stop(): Promise<void> {
    this.stopped ??= (async () => {
      const work = this.stoppers.map(async (stopper) => {
        try {
          await stopper();
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "a part of the server did not stop cleanly");
        }
      });
      await Promise.all(work);
      // A cancelled call can end after what cancelled it has returned.
      while (this.calls.size > 0) await Promise.allSettled([...this.calls]);
    })();
    return this.stopped;
  }

  /** Stop, then exit with `code`, after `limitMs` at the latest. */
  leave(reason: string, code: number, limitMs: number): void {
    if (this.leaving) return;
    this.leaving = true;
    log.info({ reason }, "stopping");
    let left = false;
    const go = (): void => {
      if (left) return;
      left = true;
      clearTimeout(timer);
      this.exit(code);
    };
    const timer = setTimeout(go, limitMs);
    void this.stop().then(this.flushed).then(go, go);
  }
}

/** The part of stdin this uses; tests pass a stand-in. */
export interface ClientInput {
  once(event: "end" | "close", listener: () => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
}

export interface ClientWatchOptions {
  onGone: (why: string) => void;
  stdin?: ClientInput;
  ppid?: () => number;
  pollMs?: number;
}

/**
 * Call `onGone`, once, when the client is gone: it closed stdin, or the
 * parent process is another one than at the start. Compared with the start,
 * not with 1, because not every system hands an orphan to process 1.
 * Windows never changes a process's parent; there the client's end closes
 * stdin. Returns a function that stops watching.
 */
export function watchForClient(opts: ClientWatchOptions): () => void {
  const stdin = opts.stdin ?? process.stdin;
  const ppid = opts.ppid ?? (() => process.ppid);
  const parent = ppid();
  const dispose = (): void => {
    stdin.off("end", onClosed);
    stdin.off("close", onClosed);
    clearInterval(timer);
  };
  const gone = (why: string): void => {
    dispose();
    opts.onGone(why);
  };
  const onClosed = (): void => gone("the client closed the connection");
  stdin.once("end", onClosed);
  stdin.once("close", onClosed);
  const timer = setInterval(() => {
    if (ppid() !== parent) gone("the process that started the server is gone");
  }, opts.pollMs ?? PARENT_POLL_MS);
  // The watch itself does not keep an idle server alive. The fake timers of
  // a test have no unref.
  timer.unref?.();
  return dispose;
}
