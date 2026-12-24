/**
 * Exit when the client stops reading the server's stdout.
 *
 * A client that goes away while a tool call is running closes the pipe the
 * server answers on. Writing the reply then fails with EPIPE, and the MCP
 * SDK listens only to stdin, so with no listener for stdout's `error` event
 * Node treated the failed write as an uncaught exception: the server logged
 * a fatal error and exited with code 1. It now logs that the client closed
 * the connection and exits with code 0. Any other write error is logged and
 * exits with code 1, since the server can no longer answer. At exit
 * Playwright kills any browser still running, as on every exit.
 */

import { getLogger } from "../core/logger.js";

const log = getLogger("mcp.stdout");

/**
 * Error codes that mean the reading end of the pipe is gone. On Windows a
 * write to a pipe whose reader has closed often fails with `EOF` rather
 * than `EPIPE`.
 */
const CLIENT_GONE: ReadonlySet<string> = new Set(["EPIPE", "EOF", "ERR_STREAM_DESTROYED", "ECONNRESET"]);

type ErrorListener = (err: unknown) => void;

/** The part of a stream this uses; tests pass a stand-in. */
export interface ErrorSource {
  on(event: "error", listener: ErrorListener): unknown;
  off(event: "error", listener: ErrorListener): unknown;
}

export interface StdoutCloseOptions {
  stream?: ErrorSource;
  exit?: (code: number) => void;
}

/** Install the listener. Returns a function that removes it. */
export function exitWhenStdoutCloses(opts: StdoutCloseOptions = {}): () => void {
  const stream: ErrorSource = opts.stream ?? (process.stdout as unknown as ErrorSource);
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let exiting = false;
  const onError: ErrorListener = (err) => {
    // A failed write can be reported more than once; exit on the first.
    if (exiting) return;
    exiting = true;
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    if (typeof code === "string" && CLIENT_GONE.has(code)) {
      log.info({ code }, "the client closed the connection; exiting");
      exit(0);
      return;
    }
    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      "could not write to the client; exiting",
    );
    exit(1);
  };
  stream.on("error", onError);
  return () => {
    stream.off("error", onError);
  };
}
