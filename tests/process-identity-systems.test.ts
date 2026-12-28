/**
 * Telling a recorded process from another one with its number, on Linux and
 * on Windows. A lock or a session's browser is taken over, or killed, by
 * what is said here: a wrong "gone" ends work that is still going on, and a
 * wrong "still running" keeps a lock for ever.
 *
 * The systems are stood in for by what the code reads of them: /proc on
 * Linux, PowerShell and taskkill on Windows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const system = vi.hoisted(() => ({
  /** Files and links under /proc. */
  proc: new Map<string, string>(),
  /** What a Windows program prints, by its file name; one that is not here fails. */
  prints: new Map<string, string>(),
  ran: [] as string[][],
}));
const inProc = (file: unknown): string => {
  const text = system.proc.get(String(file));
  if (text === undefined) throw Object.assign(new Error(`ENOENT: ${String(file)}`), { code: "ENOENT" });
  return text;
};
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const ours = (file: unknown): boolean => String(file).startsWith("/proc");
  const names = (): string[] => [...new Set([...system.proc.keys()].map((k) => k.split("/")[2]!))];
  return {
    ...real,
    readFileSync: (file: never, ...rest: never[]) => (ours(file) ? inProc(file) : real.readFileSync(file, ...rest)),
    readlinkSync: (file: never) => (ours(file) ? inProc(file) : real.readlinkSync(file)),
    promises: {
      ...real.promises,
      readFile: async (file: never, ...rest: never[]) => (ours(file) ? inProc(file) : real.promises.readFile(file, ...rest)),
      readdir: async (dir: never) => (ours(dir) ? names() : real.promises.readdir(dir)),
    },
  };
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], _options: object, done: (err: Error | null, out?: { stdout: string }) => void) => {
    const name = file.split(/[\\/]/).pop()!;
    system.ran.push([name, ...args]);
    const text = system.prints.get(name);
    if (text === undefined) done(new Error(`${name} failed`));
    else done(null, { stdout: text });
  },
}));

const BOOT = "0a1b2c3d-boot";
const running = new Set<number>();
const killed: Array<[number, unknown]> = [];

/** The module as it is on `platform`, new, since it remembers what it read. */
async function on(platform: NodeJS.Platform): Promise<typeof import("../src/core/process-identity.js")> {
  vi.stubGlobal("process", new Proxy(process, { get: (t, k) => (k === "platform" ? platform : Reflect.get(t, k)) }));
  vi.resetModules();
  return import("../src/core/process-identity.js");
}

/** A process on Linux that started `ticks` after the machine. */
function linuxProcess(pid: number | "self", ticks: number | string, { command = "node", state = "S", parent = 1, group = 0, line = "" } = {}): void {
  const behind = [state, parent, group || pid, ...Array<number>(16).fill(0), ticks, 0, 0];
  system.proc.set(`/proc/${pid}/stat`, `${pid} (${command}) ${behind.join(" ")}\n`);
  if (line) system.proc.set(`/proc/${pid}/cmdline`, line);
  if (typeof pid === "number") running.add(pid);
}

beforeEach(() => {
  system.proc.clear();
  system.prints.clear();
  system.ran.length = 0;
  running.clear();
  killed.length = 0;
  system.proc.set("/proc/sys/kernel/random/boot_id", `${BOOT}\n`);
  system.proc.set("/proc/self/ns/pid", "pid:[4026531836]");
  linuxProcess("self", 500);
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal: unknown) => {
    if (!running.has(Math.abs(pid))) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    if (signal !== 0) killed.push([pid, signal]);
    return true;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("on Linux", () => {
  const PLACE = `linux/${BOOT}/4026531836`;

  it("a process is known by the boot, the container and the moment it started, whatever its command is called", async () => {
    const { identityOf, ownIdentity, stillRunning, quickState } = await on("linux");
    linuxProcess(41, 7_000, { command: "a (b) 1 2 3" });
    const identity = await identityOf(41);
    expect(identity).toEqual({ pid: 41, start: `${PLACE}/7000` });
    expect(ownIdentity()).toEqual({ pid: process.pid, start: `${PLACE}/500` });
    expect(quickState(identity)).toBe("in use");
    expect(await stillRunning(identity)).toBe("yes");
  });

  it("another process with the same number is not taken for it", async () => {
    const { quickState, stillRunning } = await on("linux");
    linuxProcess(41, 9_000);
    const recorded = { pid: 41, start: `${PLACE}/7000` };
    expect(quickState(recorded)).toBe("gone");
    expect(await stillRunning(recorded)).toBe("no");
  });

  it.each(["Z", "X"])("one that has ended is gone, though nobody has collected it and its number is in use: %s", async (state) => {
    const { quickState, stillRunning } = await on("linux");
    const recorded = { pid: 41, start: `${PLACE}/7000` };
    linuxProcess(41, 7_000, { command: "bash" });
    expect(quickState(recorded)).toBe("in use");
    linuxProcess(41, 7_000, { command: "bash", state });
    expect(quickState(recorded)).toBe("gone");
    expect(await stillRunning(recorded)).toBe("no");
  });

  it("one from before a restart of the machine is gone, though its number is in use", async () => {
    const { quickState } = await on("linux");
    linuxProcess(41, 7_000);
    expect(quickState({ pid: 41, start: "linux/another-boot/4026531836/7000" })).toBe("gone");
  });

  it("nothing is said about one in another container, or one whose start is not known", async () => {
    const { quickState, stillRunning } = await on("linux");
    for (const start of [`linux/${BOOT}/999/7000`, "linux//4026531836/7000", null]) {
      expect(quickState({ pid: 41, start }), String(start)).toBe("unknown");
      expect(await stillRunning({ pid: 41, start }), String(start)).toBe("unknown");
    }
  });

  it("one that has ended is gone", async () => {
    const { quickState, identityOf } = await on("linux");
    expect(quickState({ pid: 41, start: `${PLACE}/7000` })).toBe("gone");
    expect(await identityOf(41)).toEqual({ pid: 41, start: null });
  });

  it("nothing is made up when /proc cannot be read, or does not say when a process started", async () => {
    linuxProcess(41, "soon");
    const { identityOf } = await on("linux");
    expect(await identityOf(41)).toEqual({ pid: 41, start: null });

    system.proc.delete("/proc/self/ns/pid");
    const hidden = await on("linux");
    linuxProcess(41, 7_000);
    expect(await hidden.identityOf(41)).toEqual({ pid: 41, start: null });
    expect(hidden.quickState({ pid: 41, start: `${PLACE}/7000` })).toBe("unknown");

    system.proc.set("/proc/self/ns/pid", "pid:[hidden]");
    expect(((await on("linux")).ownIdentity()).start).toBeNull();
  });

  it("command lines are read without `ps`, which a slim container does not have", async () => {
    const { commandLines } = await on("linux");
    linuxProcess(41, 1, { line: "chrome\0--type=browser\0" });
    linuxProcess(42, 1);
    system.proc.set("/proc/version", "Linux");
    expect(await commandLines()).toEqual(["chrome --type=browser"]);
    expect(system.ran).toEqual([]);
  });

  it("a browser is found by its mark without `ps`, which a slim container does not have", async () => {
    await on("linux");
    const { launchedPid } = await import("../src/core/browser/close-on-cancel.js");
    linuxProcess(1, 1, { group: 1, line: "sh\0--mark=a" });
    linuxProcess(40, 5, { command: "chrome (deleted) 7", group: 40, line: "/b/chrome\0--headless\0--mark=a\0" });
    linuxProcess(41, 6, { command: "chrome", parent: 40, group: 40, line: "/b/chrome --type=renderer --mark=a" });
    linuxProcess(50, 7, { command: "MiniBrowser", group: 50, line: "/w/MiniBrowser" });
    system.proc.set("/proc/50/environ", "HOME=/root\0PIXELCHECK_PROCESS_MARKS=--mark=b --home=x\0");
    expect(await launchedPid("--mark=a")).toBe(40);
    expect(await launchedPid("--mark=b")).toBe(50);
    expect(await launchedPid("--mark=c")).toBeNull();
    expect(system.ran).toEqual([]);
  });

  it("a process that leads a group is ended with it", async () => {
    const { killTree } = await on("linux");
    running.add(41);
    await killTree(41);
    expect(killed).toEqual([[-41, "SIGKILL"]]);
    await expect(killTree(42)).rejects.toMatchObject({ code: "ESRCH" });
  });
});

describe("on Windows", () => {
  it("a process is known by the moment it started, give or take what a virus scanner takes", async () => {
    const { identityOf, stillRunning } = await on("win32");
    running.add(41);
    system.prints.set("powershell.exe", "1700000000000\r\n");
    expect(await identityOf(41)).toEqual({ pid: 41, start: "epoch/1700000000000" });
    expect(await stillRunning({ pid: 41, start: "epoch/1700000008000" })).toBe("yes");
    expect(await stillRunning({ pid: 41, start: "epoch/1700000012000" })).toBe("no");
    expect(system.ran[0]!.at(-1)).toContain("Get-Process -Id 41");
  });

  it("nothing is made up when PowerShell fails or says something else", async () => {
    const { identityOf, stillRunning } = await on("win32");
    running.add(41);
    expect(await identityOf(41)).toEqual({ pid: 41, start: null });
    system.prints.set("powershell.exe", "Cannot find a process\r\n");
    expect(await identityOf(41)).toEqual({ pid: 41, start: null });
    expect(await stillRunning({ pid: 41, start: "epoch/1700000000000" })).toBe("unknown");
    system.prints.set("powershell.exe", "1700000000000");
    // A record written on another system.
    expect(await stillRunning({ pid: 41, start: "linux/b/1/2" })).toBe("unknown");
    expect(await stillRunning({ pid: 41, start: "epoch/soon" })).toBe("unknown");
    expect(await stillRunning({ pid: 41, start: "other/1" })).toBe("unknown");
  });

  it("a process is ended with those it started, and one that is gone is said to be", async () => {
    const { killTree, commandLines } = await on("win32");
    running.add(41);
    system.prints.set("taskkill.exe", "");
    await killTree(41);
    expect(system.ran).toEqual([["taskkill.exe", "/PID", "41", "/T", "/F"]]);
    await expect(killTree(42)).rejects.toMatchObject({ code: "ESRCH" });
    expect(system.ran).toHaveLength(1);
    // PixelCheck has no way to list them there, and says so.
    expect(await commandLines()).toBeNull();
  });
});

describe("a test run that is stopped", () => {
  const runner = (pid: number | undefined, exitCode: number | null = null) => ({ pid, exitCode, signalCode: null }) as never;
  const stop = async (platform: NodeJS.Platform, run: never): Promise<void> => {
    await on(platform);
    const { endRun } = await import("../src/core/test-runner/process-tree.js");
    await endRun(run, 100);
  };

  it("on Linux: takes the processes with it that it started in groups of their own, and no others", async () => {
    linuxProcess(41, 1, { group: 41 });
    linuxProcess(42, 1, { parent: 41, group: 42 });
    linuxProcess(43, 1, { parent: 42, group: 42 });
    // Ended and only waiting to be collected; someone else's.
    linuxProcess(44, 1, { parent: 41, group: 41, state: "Z" });
    linuxProcess(50, 1, { group: 50 });
    vi.mocked(process.kill).mockImplementation(((pid: number, signal: unknown) => {
      killed.push([pid, signal]);
      if (signal === "SIGKILL") system.proc.delete(`/proc/${pid}/stat`);
      return true;
    }) as never);
    await stop("linux", runner(41));
    expect(killed[0]).toEqual([41, "SIGINT"]);
    expect(killed.slice(1).sort()).toEqual([[41, "SIGKILL"], [42, "SIGKILL"], [43, "SIGKILL"]]);
  });

  it("on Windows: is ended with what it started, unless it has ended, and a failure to do so stops nothing", async () => {
    running.add(41);
    await stop("win32", runner(41));
    expect(system.ran).toEqual([["taskkill.exe", "/PID", "41", "/T", "/F"]]);
    await stop("win32", runner(41, 0));
    await stop("win32", runner(undefined));
    expect(system.ran).toHaveLength(1);
  });
});
