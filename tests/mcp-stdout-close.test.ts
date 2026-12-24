/**
 * `pixelcheck-mcp` exits cleanly when its client stops reading stdout.
 *
 * A client that goes away while a call is running closes the pipe the
 * server answers on, and the reply fails to write with EPIPE. With no
 * listener for stdout's `error` event, Node treated that as an uncaught
 * exception and the server exited with code 1 after logging a fatal error.
 *
 * The unit tests drive the listener with a stand-in stream. The process
 * test runs the built server (dist/, so `npm run build` first): after the
 * handshake it closes the end of the pipe it reads the server's stdout
 * from, sends one more request, and expects exit code 0 once the server
 * tries to answer.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exitWhenStdoutCloses, type ErrorSource } from "../src/mcp/stdout-close.js";

function errnoError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`write ${code}`);
  err.code = code;
  return err;
}

describe("exitWhenStdoutCloses", () => {
  it("exits with code 0 when the client closed the pipe (EPIPE)", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: (c) => codes.push(c) });
    stream.emit("error", errnoError("EPIPE"));
    expect(codes).toEqual([0]);
  });

  it("exits with code 0 when Windows reports the closed pipe as EOF", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: (c) => codes.push(c) });
    stream.emit("error", errnoError("EOF"));
    expect(codes).toEqual([0]);
  });

  it("exits with code 0 when the stream was already destroyed", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: (c) => codes.push(c) });
    stream.emit("error", errnoError("ERR_STREAM_DESTROYED"));
    expect(codes).toEqual([0]);
  });

  it("exits with code 1 on any other write error", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: (c) => codes.push(c) });
    stream.emit("error", errnoError("EIO"));
    expect(codes).toEqual([1]);
  });

  it("exits once when the failed write is reported more than once", () => {
    const stream = new EventEmitter();
    const codes: number[] = [];
    exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: (c) => codes.push(c) });
    stream.emit("error", errnoError("EPIPE"));
    stream.emit("error", errnoError("EPIPE"));
    expect(codes).toEqual([0]);
  });

  it("removes its listener when asked", () => {
    const stream = new EventEmitter();
    const remove = exitWhenStdoutCloses({ stream: stream as unknown as ErrorSource, exit: () => {} });
    expect(stream.listenerCount("error")).toBe(1);
    remove();
    expect(stream.listenerCount("error")).toBe(0);
  });
});

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");
const EXIT_LIMIT_MS = 10_000;

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stdout-close-test", version: "0" },
  },
});
const INITIALIZED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });

describe("pixelcheck-mcp and a client that stopped reading", () => {
  let home: string;

  beforeAll(() => {
    if (!fs.existsSync(SERVER_ENTRY)) {
      throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
    }
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-stdout-close-"));
  });

  afterAll(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("exits with code 0 when it cannot write its answer", async () => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PIXELCHECK_HOME: home, PIXELCHECK_LOG_LEVEL: "error" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    );
    const killer = setTimeout(() => child.kill(), 30_000);
    let poll: NodeJS.Timeout | undefined;
    try {
      child.stdin.write(`${INITIALIZE}\n`);
      const answered = await Promise.race([
        new Promise<boolean>((resolve) => {
          poll = setInterval(() => {
            if (stdout.includes('"serverInfo"')) resolve(true);
          }, 10);
        }),
        exited.then(() => false),
      ]);
      clearInterval(poll);
      expect(answered, `the server exited before the handshake:\n${stderr.slice(-2000)}`).toBe(true);

      // Stop reading: close this end of the pipe the server writes to.
      child.stdout.destroy();
      child.stdin.write(`${INITIALIZED}\n${LIST_TOOLS}\n`);

      const started = Date.now();
      const result = await Promise.race([
        exited,
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), EXIT_LIMIT_MS)),
      ]);
      expect(result, `the server did not exit within ${EXIT_LIMIT_MS} ms:\n${stderr.slice(-2000)}`).not.toBe(
        "timeout",
      );
      expect(result, `stderr:\n${stderr.slice(-2000)}`).toEqual({ code: 0, signal: null });
      expect(Date.now() - started).toBeLessThan(EXIT_LIMIT_MS);
    } finally {
      clearInterval(poll);
      clearTimeout(killer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }, 60_000);
});
