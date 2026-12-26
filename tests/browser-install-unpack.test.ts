/**
 * Unpacking a downloaded browser, which takes seconds to minutes.
 *
 * It used to run synchronously and without a time limit, so an MCP server
 * answered nothing while it lasted, and an archiver that hung kept the
 * server and the install lock for good. These tests put archivers of their
 * own first on PATH, point PLAYWRIGHT_BROWSERS_PATH at an empty temp folder
 * and replace `https.get`, so nothing touches the real browser cache or the
 * network.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFileSync, spawn } from "node:child_process";

const httpsGet = vi.hoisted(() => vi.fn());
vi.mock("node:https", async (importActual) => {
  const actual = await importActual<typeof import("node:https")>();
  return { ...actual, get: httpsGet, default: { ...actual, get: httpsGet } };
});

import { ensureFfmpeg, ensureHeadlessShell, ffmpegNames, resolveFfmpeg, resolveHeadlessShell } from "../src/core/browser-install.js";
import { UNPACK_LIMIT_MS, _setUnpackLimitForTests } from "../src/core/unpack-zip.js";
import { buildDefaultRegistry } from "../src/mcp/server.js";

function found(cmd: string): string | null {
  try {
    return execFileSync("which", [cmd], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/** Found before a test puts its own archivers first on PATH. */
const REAL_UNZIP = found("unzip");
const shell = resolveHeadlessShell();
/** These tests use shell scripts as archivers, and `zip` to make the archive. */
const runnable =
  process.platform !== "win32" &&
  found("zip") !== null &&
  REAL_UNZIP !== null &&
  shell !== null &&
  shell.platform !== null &&
  shell.browserVersion !== "" &&
  ffmpegNames().archive !== null;

let root: string;
let browsersDir: string;
let binDir: string;
let started: string;
const saved: Record<string, string | undefined> = {};

function setEnv(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unpack-test-")));
  browsersDir = path.join(root, "browsers");
  binDir = path.join(root, "bin");
  started = path.join(root, "started");
  const tmp = path.join(root, "tmp");
  for (const dir of [browsersDir, binDir, tmp]) fs.mkdirSync(dir);
  setEnv({
    PLAYWRIGHT_BROWSERS_PATH: browsersDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    TMPDIR: tmp,
  });
  httpsGet.mockReset();
});

afterEach(() => {
  _setUnpackLimitForTests(null);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Put an archiver first on PATH. It writes its process id to `started`, then runs `body`. */
function archiver(name: "unzip" | "tar", body: string): void {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho $$ >> "${started}"\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

/** The real `unzip`, starting only after `seconds`. */
function slowUnzip(seconds: number): void {
  archiver("unzip", `sleep ${seconds}\nexec "${REAL_UNZIP}" "$@"`);
}

/** A zip holding one file at `rel`. */
function zipOf(rel: string): Buffer {
  const dir = fs.mkdtempSync(path.join(root, "zip-src-"));
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), "#!/bin/sh\necho ok\n");
  execFileSync("zip", ["-q", "-r", "out.zip", rel], { cwd: dir });
  return fs.readFileSync(path.join(dir, "out.zip"));
}

const shellZip = (): Buffer => zipOf(path.relative(shell!.installDir, shell!.executablePath));

type Reply = Readable & { statusCode: number; headers: Record<string, string> };

function serve(body: Buffer): void {
  httpsGet.mockImplementation((_url: URL, _opts: unknown, cb: (res: Reply) => void) => {
    const res = Readable.from([body]) as Reply;
    res.statusCode = 200;
    res.headers = { "content-length": String(body.length) };
    setImmediate(() => cb(res));
    return new EventEmitter();
  });
}

/** What Node does with a host that never answers, without the 30 s. */
function serveNothing(): void {
  httpsGet.mockImplementation(() => {
    const req = new EventEmitter() as EventEmitter & { destroy: (err?: Error) => void };
    req.destroy = (err?: Error) => void setImmediate(() => req.emit("error", err ?? new Error("destroyed")));
    setTimeout(() => req.emit("timeout"), 5);
    return req;
  });
}

async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const archiverPids = (): number[] =>
  fs.existsSync(started) ? fs.readFileSync(started, "utf8").trim().split("\n").map(Number) : [];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!runnable)("unpacking a browser", () => {
  it("does not keep other calls waiting: list_capabilities replies within 1 second", async () => {
    slowUnzip(3);
    serve(shellZip());
    const registry = buildDefaultRegistry();
    const installing = ensureHeadlessShell();
    await until(() => archiverPids().length > 0);
    const reply = await registry.get("list_capabilities")!.handler({});
    // Counted from the moment the archiver started: when unpacking blocks
    // the process, nothing here runs until it is over.
    const waited = Date.now() - fs.statSync(started).mtimeMs;
    expect(reply.isError).not.toBe(true);
    expect(waited).toBeLessThan(1000);
    expect((await installing).status).toBe("installed");
  }, 20_000);

  it("does not keep other work waiting for ffmpeg either", async () => {
    slowUnzip(2);
    serve(zipOf(ffmpegNames().executable));
    const installing = ensureFfmpeg();
    await until(() => archiverPids().length > 0);
    expect(Date.now() - fs.statSync(started).mtimeMs).toBeLessThan(1000);
    expect((await installing).status).toBe("installed");
  }, 20_000);

  it("allows an archiver 120 seconds", () => {
    expect(UNPACK_LIMIT_MS).toBe(120_000);
  });

  it("stops an archiver that never ends, deletes the half-unpacked files and says so", async () => {
    // Writes part of the browser, then hangs. $5 is the target folder.
    archiver("unzip", 'mkdir -p "$5/part"; echo half > "$5/part/file"; exec sleep 60');
    archiver("tar", "exec sleep 60");
    serve(shellZip());
    // Long enough for a busy machine to start the archiver, which then says so.
    _setUnpackLimitForTests(2000);
    const at = Date.now();
    const heal = await ensureHeadlessShell();
    expect(Date.now() - at).toBeLessThan(6500);
    expect(heal.status).toBe("error");
    expect(heal.message).toMatch(/unpacking it took longer than 2 s/);
    expect(heal.message).toMatch(/deleted/);
    expect(heal.message).toMatch(/npx playwright install chromium-headless-shell/);
    // The limit is for the whole step, so the second archiver is not started.
    expect(archiverPids()).toHaveLength(1);
    expect(archiverPids().filter(alive)).toEqual([]);
    // No partial folder, no lock, no downloaded archive.
    expect(fs.readdirSync(browsersDir)).toEqual([]);
    expect(fs.readdirSync(process.env.TMPDIR!)).toEqual([]);

    // Nothing stands in the way of the next try.
    _setUnpackLimitForTests(null);
    fs.rmSync(path.join(binDir, "unzip"));
    expect((await ensureHeadlessShell()).status).toBe("installed");
  }, 20_000);

  it("uses the second archiver when the first fails", async () => {
    archiver("unzip", "echo broken >&2; exit 3");
    archiver("tar", `exec "${REAL_UNZIP}" -o -q "$2" -d "$4"`);
    serve(shellZip());
    expect((await ensureHeadlessShell()).status).toBe("installed");
    expect(archiverPids()).toHaveLength(2);
  });

  it("gives each archiver's own reason when both fail", async () => {
    archiver("unzip", "echo 'write error (disk full?)' >&2; exit 50");
    archiver("tar", "echo 'No space left on device' >&2; exit 1");
    serve(shellZip());
    const heal = await ensureHeadlessShell();
    expect(heal.status).toBe("error");
    expect(heal.message).toContain("unzip: exit code 50: write error (disk full?)");
    expect(heal.message).toContain("tar: exit code 1: No space left on device");
    expect(fs.readdirSync(browsersDir)).toEqual([]);
  });

  it("says an archiver is not installed", async () => {
    process.env.PATH = binDir;
    serve(Buffer.from("not used"));
    const heal = await ensureHeadlessShell();
    expect(heal.status).toBe("error");
    expect(heal.message).toContain("unzip: not installed");
    expect(heal.message).toContain("tar: not installed");
    expect(heal.message).toMatch(/Install `unzip`/);
  });

  it("deletes what an install that was killed left behind, and nothing of one that runs", async () => {
    const gone = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).toString());
    const base = shell!.installDir.split(path.sep).pop()!;
    const kept = [`${base}.partial-${process.ppid}`, `${base}.partial-notes`];
    for (const name of [`${base}.partial-${gone}`, ...kept]) {
      fs.mkdirSync(path.join(browsersDir, name));
      fs.writeFileSync(path.join(browsersDir, name, "half"), "");
    }
    serve(shellZip());
    expect((await ensureHeadlessShell()).status).toBe("installed");
    expect(fs.readdirSync(browsersDir).sort()).toEqual([base, ...kept].sort());
  });
});

describe.skipIf(!runnable)("installs in separate processes", () => {
  function probe(): { child: ReturnType<typeof spawn>; result: Promise<{ status: string }> } {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.resolve("tests/fixtures/browser-install/install-probe.ts"), path.join(root, "shell.zip"), path.join(root, "downloads")],
      { env: process.env, stdio: ["ignore", "pipe", "inherit"] },
    );
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const result = new Promise<{ status: string }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out) as { status: string }) : reject(new Error(`exit ${code}`))));
    });
    return { child, result };
  }

  it("two at once: one installs, the other waits and uses what it installed", async () => {
    fs.writeFileSync(path.join(root, "shell.zip"), shellZip());
    slowUnzip(1);
    const statuses = (await Promise.all([probe().result, probe().result])).map((r) => r.status);
    expect(statuses.sort()).toEqual(["already-present", "installed"]);
    expect(fs.readFileSync(path.join(root, "downloads"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(fs.readdirSync(browsersDir)).toEqual([path.basename(shell!.installDir)]);
  }, 40_000);

  it("told to stop while unpacking: the archiver ends too and no half-unpacked folder stays", async () => {
    fs.writeFileSync(path.join(root, "shell.zip"), shellZip());
    archiver("unzip", 'mkdir -p "$5/part"; echo half > "$5/part/file"; exec sleep 60');
    const { child, result } = probe();
    const ended = result.catch((err: Error) => err.message);
    // Until the archiver has written and only hangs. Killed earlier, the
    // script's own `mkdir` could still make the folder again.
    const half = (): boolean =>
      fs.readdirSync(browsersDir).some((n) => fs.existsSync(path.join(browsersDir, n, "part", "file")));
    await until(half, 20_000);
    child.kill("SIGTERM");
    await ended;
    await until(() => !archiverPids().some(alive));
    expect(fs.readdirSync(browsersDir).filter((n) => n.includes(".partial-"))).toEqual([]);
  }, 40_000);
});

describe("a network that never answers", () => {
  it.skipIf(!runnable)("asks each host once, so ffmpeg fails after 2 waits of 30 s, not 3", async () => {
    serveNothing();
    const heal = await ensureFfmpeg();
    expect(heal.status).toBe("error");
    expect(heal.message).toContain("no data for 30 s");
    const hosts = httpsGet.mock.calls.map((c) => (c[0] as URL).host);
    expect(new Set(hosts).size).toBe(hosts.length);
    expect(hosts.length * 30_000).toBeLessThanOrEqual(60_000);
    expect(fs.existsSync(`${resolveFfmpeg()!.installDir}.lock`)).toBe(false);
  });
});
