/** Where the background program has its files, who may open them, and what it and a command tell each other. */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { allDaemons, daemonFolder, daemonPlace, makePrivateFolder, newSocket, projectRoot, readState, removeState, writeState, type DaemonState } from "../src/daemon/place.js";
import { changedSettings, LINE_MAX_BYTES, readLine, sameToken, settingsNow } from "../src/daemon/protocol.js";

const POSIX = process.platform !== "win32";
let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-files-")));
  vi.stubEnv("PIXELCHECK_HOME", path.join(dir, "home"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const state = (more: Partial<DaemonState> = {}): DaemonState => ({ pid: 7, start: "epoch/1", version: "5.0.0", socket: path.join(dir, "s.sock"), token: "t", root: dir, ...more });

describe("the project", () => {
  const folder = (...parts: string[]): string => {
    const at = path.join(dir, ...parts);
    fs.mkdirSync(at, { recursive: true });
    return at;
  };

  it("is the git checkout around a folder, before a package in it", () => {
    folder("app", ".git");
    fs.writeFileSync(path.join(folder("app", "packages", "web"), "package.json"), "{}");
    expect(projectRoot(folder("app", "packages", "web", "src"))).toBe(path.join(dir, "app"));
  });

  it("is the nearest package without one, and the folder itself without either", () => {
    fs.writeFileSync(path.join(folder("web"), "package.json"), "{}");
    expect([path.join(dir, "web"), "/"]).toContain(projectRoot(folder("web", "src")));
    const alone = folder("alone");
    // A checkout around the system's temp folder would be found first.
    if (projectRoot(dir) === dir) expect(projectRoot(alone)).toBe(alone);
  });

  it("is the same one through a link", () => {
    fs.writeFileSync(path.join(folder("web"), "package.json"), "{}");
    if (!POSIX) return;
    fs.symlinkSync(path.join(dir, "web"), path.join(dir, "link"));
    expect(daemonPlace(projectRoot(path.join(dir, "link")))).toEqual(daemonPlace(projectRoot(path.join(dir, "web"))));
  });

  it("has a program of its own", () => {
    expect(daemonPlace("/a").state).not.toBe(daemonPlace("/b").state);
    expect(path.dirname(daemonPlace("/a").state)).toBe(daemonFolder());
  });
});

describe("the state file", () => {
  it("is read back, and only its owner can read it", () => {
    makePrivateFolder(daemonFolder());
    const place = daemonPlace(dir);
    writeState(place.state, state());
    expect(readState(place.state)).toEqual(state());
    expect(allDaemons()).toEqual([{ place, state: state() }]);
    if (POSIX) expect(fs.statSync(place.state).mode & 0o777).toBe(0o600);
  });

  it("counts for nothing when it is damaged", () => {
    const file = path.join(dir, "x.json");
    for (const text of ["", "{", "null", "{}", JSON.stringify({ ...state(), pid: "7" }), JSON.stringify({ ...state(), token: "" })]) {
      fs.writeFileSync(file, text);
      expect(readState(file)).toBeNull();
    }
    expect(allDaemons()).toEqual([]);
  });

  it("is removed only by the program it is of", () => {
    makePrivateFolder(daemonFolder());
    const place = daemonPlace(dir);
    writeState(place.state, state({ token: "new" }));
    removeState(place, state({ token: "old" }));
    expect(readState(place.state)?.token).toBe("new");
    removeState(place, state({ token: "new" }));
    expect(readState(place.state)).toBeNull();
  });
});

describe.runIf(POSIX)("the folder", () => {
  it("is closed to others, also one that was open", () => {
    const at = path.join(dir, "open");
    fs.mkdirSync(at, { mode: 0o755 });
    makePrivateFolder(at);
    expect(fs.statSync(at).mode & 0o777).toBe(0o700);
  });

  it("is not used when it is a link to another", () => {
    fs.mkdirSync(path.join(dir, "real"));
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
    expect(() => makePrivateFolder(path.join(dir, "link"))).toThrow(/is not a folder of this user/);
  });

  it("holds the socket, unless its path is too long for one", () => {
    const short = newSocket(daemonPlace(dir));
    expect(Buffer.byteLength(short)).toBeLessThanOrEqual(103);
    vi.stubEnv("PIXELCHECK_HOME", path.join(dir, "x".repeat(100)));
    const long = newSocket(daemonPlace(dir));
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(103);
    expect(path.basename(path.dirname(long))).toBe(`pixelcheck-${process.getuid!()}`);
    expect(fs.statSync(path.dirname(long)).mode & 0o777).toBe(0o700);
  });

  it("gets another socket at every start", () => {
    expect(newSocket(daemonPlace(dir))).not.toBe(newSocket(daemonPlace(dir)));
  });
});

describe("settings", () => {
  const env = { PIXELCHECK_ALLOW_HOSTS: "nas.local", ANTHROPIC_API_KEY: "not-a-key", https_proxy: "http://p:1", PATH: "/bin", PIXELCHECK_SESSION: "a", PIXELCHECK_HOME: "/h", PIXELCHECK_EMPTY: "" };

  it("are those PixelCheck and its browser read, none in clear", () => {
    const now = settingsNow("t", env);
    expect(Object.keys(now)).toEqual(["ANTHROPIC_API_KEY", "PIXELCHECK_ALLOW_HOSTS", "https_proxy"]);
    expect(JSON.stringify(now)).not.toMatch(/not-a-key|nas\.local/);
    expect(settingsNow("other", env).ANTHROPIC_API_KEY).not.toBe(now.ANTHROPIC_API_KEY);
  });

  it("that differ are named: changed, added and gone", () => {
    const theirs = settingsNow("t", { ...env, PIXELCHECK_ALLOW_HOSTS: "", PIXELCHECK_TOOLS: "core", https_proxy: "http://q:1" });
    expect(changedSettings(settingsNow("t", env), theirs)).toEqual(["PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_TOOLS", "https_proxy"]);
    expect(changedSettings(settingsNow("t", env), settingsNow("t", { ...env }))).toEqual([]);
  });
});

it("a token is only itself", () => {
  expect([sameToken("abc", "abc"), sameToken("abd", "abc"), sameToken("", "abc"), sameToken(undefined, "abc"), sameToken(["abc"], "abc")]).toEqual([true, false, false, false, false]);
});

describe("a line", () => {
  /** What `readLine` makes of what the other side writes before it closes. */
  async function lineOf(write: (socket: net.Socket) => void): Promise<string> {
    const at = POSIX ? path.join(dir, "l.sock") : `\\\\.\\pipe\\daemon-files-${process.pid}`;
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      write(socket);
    });
    await new Promise<void>((r) => server.listen(at, r));
    const socket = net.connect(at);
    try {
      return await readLine(socket);
    } finally {
      socket.destroy();
      await new Promise((r) => server.close(r));
    }
  }

  it("arrives whole, in however many parts", async () => {
    const text = "\u00e9".repeat(100_000);
    const bytes = Buffer.from(`${text}\nmore`);
    expect(await lineOf((s) => (s.write(bytes.subarray(0, 70_001)), setTimeout(() => s.end(bytes.subarray(70_001)), 20)))).toBe(text);
  });

  it("is an error when the other side closes before its end", async () => {
    await expect(lineOf((s) => s.end("half"))).rejects.toThrow("the connection was closed");
  });

  it("is an error when it does not end", async () => {
    const chunk = Buffer.alloc(8 * 1024 * 1024, 97);
    const chunks = LINE_MAX_BYTES / chunk.length + 1;
    await expect(lineOf((s) => void Array.from({ length: chunks }, () => s.write(chunk)))).rejects.toThrow("too long");
  });
});
