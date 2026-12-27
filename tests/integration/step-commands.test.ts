/**
 * `pixelcheck open`, `click`, `see` and the others, as an assistant with a
 * shell uses them: the real program (dist/, so `npm run build` first), its
 * background program and a real Chromium.
 *
 * What matters most is that no browser is left behind: when the background
 * program is killed, when the terminal is closed, and when nobody goes on.
 * Those tests watch processes by their pids, so they are for macOS and Linux.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { stepGuide } from "../../src/commands/step-guide.js";
import { settingsNow } from "../../src/daemon/protocol.js";
import type { DaemonState } from "../../src/daemon/place.js";
import { getPackageVersion } from "../../src/core/version.js";
import { running } from "../helpers/processes.js";
import { startRealServer, waitUntil } from "../helpers/real-server.js";

const PIXELCHECK = path.resolve("dist/bin.js");
const POSIX = process.platform !== "win32";
const PASSWORD = "hunter2-secret";
/** No browser may be left longer than this. */
const GONE_WITHIN_MS = 5_000;

const PAGES: Record<string, string> = {
  "/shop": `<title>Shop</title><h1>Shop</h1><form onsubmit="return false"><label>Town <input id="town" name="town"></label>
    <label>Size <select><option>Small</option><option>Large</option></select></label><label>Photo <input id="photo" type="file"></label>
    <button type="button" onclick="document.title='saved ' + document.querySelector('#town').value">Save</button></form>
    <button onclick="document.title = confirm('Sure?') ? 'deleted' : 'kept'">Delete</button>
    <p id="total" style="margin-top:1500px">Total 12</p><a href="/terms">Terms</a>`,
  "/terms": "<title>Terms</title><h1>Terms</h1>",
  "/login": `<title>Sign in</title><h1>Sign in</h1><label>Email <input id="user" type="email"></label>
    <label>Password <input id="pw" type="password" oninput="document.title = this.value.length + ' characters'"></label>`,
};

let site: http.Server;
let origin: string;
let workspace: string;
let home: string;
let project: string;

beforeAll(async () => {
  if (!fs.existsSync(PIXELCHECK)) throw new Error(`Missing ${PIXELCHECK}. Run \`npm run build\` before this test.`);
  site = http.createServer((req, res) => {
    const body = PAGES[new URL(req.url!, "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(`<!doctype html>${body ?? ""}`);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://localhost:${(site.address() as AddressInfo).port}`;
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "step-commands-")));
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  const folder = fs.mkdtempSync(path.join(workspace, "t-"));
  home = path.join(folder, "home");
  project = path.join(folder, "project");
  fs.mkdirSync(path.join(project, "deep", "down"), { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
});

afterEach(async () => {
  await pixelcheck(["close", "--all"]);
});

interface Result {
  code: number | null;
  out: string;
  err: string;
}

const environment = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, PIXELCHECK_HOME: home, LOG_LEVEL: "error", ...more };
  delete env.ANTHROPIC_API_KEY;
  return env;
};

function begin(args: string[], { env, cwd = project }: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): ChildProcess {
  return spawn(process.execPath, [PIXELCHECK, ...args], { cwd, env: environment(env), stdio: ["pipe", "pipe", "pipe"] });
}

function result(child: ChildProcess, input = ""): Promise<Result> {
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk) => (out += String(chunk)));
  child.stderr!.on("data", (chunk) => (err += String(chunk)));
  child.stdin!.on("error", () => undefined).end(input);
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() })));
}

const pixelcheck = (args: string[], opts?: Parameters<typeof begin>[1] & { input?: string }): Promise<Result> => result(begin(args, opts), opts?.input);

/** The reply of a command given with --json. */
async function asked(args: string[], opts?: Parameters<typeof begin>[1]): Promise<any> {
  const { out, err } = await pixelcheck([...args, "--json"], opts);
  if (!out) throw new Error(`no reply to ${args.join(" ")}: ${err}`);
  return JSON.parse(out);
}

const daemons = (): DaemonState[] => {
  const dir = path.join(home, "daemon");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
  return names.map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), "utf-8")) as DaemonState);
};

/** The pids of the browsers of the open sessions. */
const browsers = (): number[] => {
  const dir = path.join(home, "run");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
  return names.flatMap((n) => {
    const { browser } = JSON.parse(fs.readFileSync(path.join(dir, n), "utf-8")) as { browser: { pid: number } | null };
    return browser ? [browser.pid] : [];
  });
};

/** Wait until none of `pids` runs, at most five seconds. Returns those that still do. */
async function leftOf(pids: number[]): Promise<number[]> {
  for (const until = Date.now() + GONE_WITHIN_MS; ; ) {
    const left = running(pids);
    if (left.length === 0 || Date.now() > until) return left;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const title = async (): Promise<string> => String((await asked(["see"])).result.title).replace(/<<<.*?>>>/g, "");

describe("the guide", () => {
  /** The words of a line, as a shell splits it. */
  const words = (line: string): string[] => [...line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  const examples = (text: string): string[] => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.trim().split("\n"));

  it("has only commands that work", async () => {
    const lines = examples(stepGuide());
    expect(lines.length).toBeGreaterThan(20);
    const wrong: string[] = [];
    let list = "";
    for (const line of lines) {
      const [program, ...args] = words(line);
      expect(program).toBe("pixelcheck");
      const save = /\[(e\d+)\] button "Save"/.exec(list)?.[1];
      const given = args.map((arg) => (arg === "e8" ? save! : arg.replace("http://localhost:3000", origin)));
      const { code, out, err } = await pixelcheck(given);
      if (code !== 0) wrong.push(`${line}: ${code} ${out} ${err}`);
      if (out.includes("refs")) list = JSON.parse(out.split("\n")[0]!).refs?.list ?? list;
    }
    expect(wrong).toEqual([]);
  }, 180_000);

  it("is what the skill says to run, and names only commands that exist", async () => {
    const skill = fs.readFileSync("skills/pixelcheck/SKILL.md", "utf-8");
    expect(examples(skill)).toEqual(["pixelcheck skills get"]);
    const { code, out } = await pixelcheck(["skills", "get"]);
    expect([code, out]).toEqual([0, stepGuide().trim()]);
    const named = new Set([...`${skill}${out}`.matchAll(/`?pixelcheck ([a-z]+)/g)].map((m) => m[1]!));
    named.delete("tools");
    const { out: help } = await pixelcheck(["--help"]);
    expect([...named].filter((name) => !new RegExp(`^  ${name}\\b`, "m").test(help))).toEqual([]);
  }, 30_000);
});

describe("a command", () => {
  it("goes on where the one before stopped, from any folder of the project", async () => {
    // Its settings are those of the project, there too. With others, the background program refuses.
    fs.writeFileSync(path.join(project, ".env"), "PIXELCHECK_DIAGNOSTICS=full\n");
    await pixelcheck(["open", `${origin}/shop`]);
    await pixelcheck(["fill", 'textbox "Town"', "Riga"], { cwd: path.join(project, "deep", "down") });
    const clicked = await asked(["click", 'button "Save"']);
    expect(clicked).toMatchObject({ ok: true, exit_code: 0, result: { status: "ok" } });
    expect(await title()).toBe("saved Riga");
    expect(daemons()).toHaveLength(1);
    // It leads a group of its own: Ctrl+C is meant for the command.
    if (POSIX) expect(process.kill(-daemons()[0]!.pid, 0)).toBe(true);
  }, 60_000);

  it.runIf(POSIX)("types a password without showing it", async () => {
    // Stands in for 1Password's program.
    const programs = path.join(home, "programs");
    fs.mkdirSync(programs, { recursive: true });
    fs.writeFileSync(path.join(programs, "op"), `#!/bin/sh\ncase "$3" in */password) printf %s '${PASSWORD}' ;; *) printf %s ana@shop.example ;; esac\n`, { mode: 0o700 });
    const secret = { name: "shop", site: origin, fields: ["username", "password"], source: { kind: "1password", item: "op://Private/Shop" } };
    fs.writeFileSync(path.join(home, "secrets.json"), JSON.stringify({ version: 1, secrets: [secret] }));
    const env = { PATH: `${programs}${path.delimiter}${process.env.PATH}` };

    await pixelcheck(["open", `${origin}/login`], { env });
    const refused = await pixelcheck(["fill", "#pw", "--secret", "shop"], { env });
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/As a command: pixelcheck open <url> --site <site> --profile <name>/);

    const named = ["--session", "signed-in"];
    await pixelcheck(["open", `${origin}/login`, "--site", new URL(origin).host, "--profile", "shop", ...named], { env });
    const replies = [
      await pixelcheck(["fill", "#user", "--secret", "shop", "--username", ...named], { env }),
      await pixelcheck(["fill", 'textbox "Password"', "--secret", "shop", ...named], { env }),
      await pixelcheck(["see", ...named], { env }),
    ];
    expect(replies.map((r) => [r.code, r.err])).toEqual([[0, ""], [0, ""], [0, ""]]);
    // It is in the field.
    expect(replies[2]!.out).toContain(`${PASSWORD.length} characters`);
    expect(JSON.stringify(replies)).not.toContain(PASSWORD);
  }, 90_000);

  it("replies as the MCP server does", async () => {
    const server = await startRealServer(path.join(home, "mcp"), {}, project);
    try {
      const names = await server.call("list_personas", {});
      expect((await pixelcheck(["call", "list_personas"])).out).toBe(names.texts.join("\n"));
      const seen = await server.call("see", { url: `${origin}/terms`, session: "default", refs: true });
      const opened = JSON.parse((await pixelcheck(["open", `${origin}/terms`])).out);
      expect(Object.keys(opened)).toEqual(Object.keys(seen.json));
    } finally {
      await server.close();
    }
  }, 60_000);

  it("says with its exit code whether it was the page, or the command", async () => {
    expect(await pixelcheck(["click", "e1"])).toMatchObject({ code: 1, err: "No page is open. Open one first: pixelcheck open <url>" });
    expect(daemons()).toEqual([]);
    await pixelcheck(["open", `${origin}/terms`]);
    const page = await asked(["click", "#nothing", "--timeout", "300"]);
    expect(page).toMatchObject({ ok: false, exit_code: 1, result: { status: "error" } });
    const wrong: Array<[string[], RegExp]> = [
      [["click", "Sign in"], /names no element/],
      [["click"], /missing required argument/],
      [["see", "--colour"], /unknown option/],
      [["act", "[{]"], /This is not JSON/],
      [["act", '[{"type":"click"}]'], /steps\[0\]/],
      [["call", "sees"], /unknown tool/],
      [["call", "see", "[]"], /JSON object/],
      [["open", origin, "--viewport", "big"], /--viewport takes/],
    ];
    for (const [args, says] of wrong) {
      const { code, out, err } = await pixelcheck(args);
      expect([args, code]).toEqual([args, 2]);
      expect(out + err).toMatch(says);
    }
  }, 60_000);

  it("reads steps from standard input", async () => {
    const steps = JSON.stringify([{ type: "fill", selector: "#town", value: `it's "quoted"` }, { type: "click", find: { role: "button", name: "Save" } }]);
    const { code } = await pixelcheck(["act", "-", "--url", `${origin}/shop`], { input: steps });
    expect(code).toBe(0);
    expect(await title()).toBe(`saved it's "quoted"`);
  }, 60_000);

  it("that is stopped leaves its browser free at once", async () => {
    await pixelcheck(["open", `${origin}/shop`]);
    const waits = begin(["wait", "60000"]);
    await new Promise((r) => setTimeout(r, 1_500));
    waits.kill("SIGINT");
    const before = Date.now();
    expect(await title()).toBe("Shop");
    expect(Date.now() - before).toBeLessThan(15_000);
  }, 60_000);

  it("does not start two background programs when two are given at once", async () => {
    const both = await Promise.all(["one", "two"].map((session) => pixelcheck(["open", `${origin}/terms`, "--session", session])));
    expect(both.map((r) => r.code)).toEqual([0, 0]);
    expect((await asked(["sessions"])).result.sessions.map((s: { name: string }) => s.name).sort()).toEqual(["one", "two"]);
    expect(daemons()).toHaveLength(1);
  }, 60_000);
});

describe("a background program that does not fit the command", () => {
  /** Say something to it as a command of another version would. */
  async function say(message: object): Promise<string> {
    const [state] = daemons();
    const socket = net.connect(state!.socket);
    let out = "";
    socket.on("data", (chunk) => (out += String(chunk))).on("error", () => undefined);
    socket.write(`${JSON.stringify({ token: state!.token, version: getPackageVersion(), settings: settingsNow(state!.token, environment()), pid: process.pid, op: "call", tool: "list_personas", ...message })}\n`);
    await new Promise((r) => socket.on("close", r));
    return out;
  }

  it("is replaced when nothing is open, and otherwise refuses and stays", async () => {
    await pixelcheck(["open", `${origin}/terms`]);
    const [first] = daemons();
    const refused = JSON.parse(await say({ version: "99.0.0" }));
    expect(refused).toMatchObject({ refused: "version_mismatch", message: expect.stringContaining("the session default open") });
    expect(await title()).toBe("Terms");

    const env = { PIXELCHECK_ALLOW_HOSTS: "10.9.8.7" };
    const changed = await asked(["see"], { env });
    expect(changed).toMatchObject({ exit_code: 2, error_code: "settings_changed" });
    expect(changed.notes[0]).toMatch(/^PIXELCHECK_ALLOW_HOSTS is not set as when/);
    expect(changed.notes[0]).not.toContain("10.9.8.7");

    await pixelcheck(["close"]);
    expect(await asked(["open", `${origin}/terms`], { env })).toMatchObject({ exit_code: 0 });
    expect(daemons()).toHaveLength(1);
    expect(daemons()[0]!.pid).not.toBe(first!.pid);
    await pixelcheck(["close"], { env });
    expect(JSON.parse(await say({ version: "99.0.0" }))).toEqual({ leaving: true });
    expect(daemons()).toEqual([]);
  }, 90_000);

  it("answers nobody who does not know its token", async () => {
    await pixelcheck(["open", `${origin}/terms`]);
    expect(await say({ token: "0".repeat(48) })).toBe("");
    expect(await say({ token: undefined, op: "stop" })).toBe("");
    expect(await title()).toBe("Terms");
  }, 60_000);

  it.runIf(POSIX)("keeps its files to its user", async () => {
    await pixelcheck(["open", `${origin}/terms`]);
    const mode = (file: string): string => (fs.statSync(file).mode & 0o777).toString(8);
    const [state] = daemons();
    const dir = path.join(home, "daemon");
    expect(mode(dir)).toBe("700");
    expect(mode(path.dirname(state!.socket))).toBe("700");
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith(".sock")).map((n) => mode(path.join(dir, n)))).toEqual(["600", "600"]);
  }, 60_000);
});

describe("no browser is left", () => {
  it("when the background program is killed, and the next command says what happened", async () => {
    await pixelcheck(["open", `${origin}/shop`]);
    const pids = browsers();
    expect(running(pids)).toHaveLength(1);
    process.kill(daemons()[0]!.pid, "SIGKILL");
    expect(await leftOf(pids)).toEqual([]);
    expect(await pixelcheck(["see"])).toMatchObject({ code: 1, err: expect.stringContaining("it crashed or was killed, and its pages with it") });
    const again = await asked(["open", `${origin}/shop`]);
    expect(again).toMatchObject({ exit_code: 0, notes: [expect.stringContaining("this is a new browser")] });
  }, 60_000);

  it.runIf(POSIX)("when the terminal is closed", async () => {
    const pipe = path.join(home, "..", "typed");
    const said = path.join(home, "..", "said");
    // A shell that waits for commands and has no other above it, like the one of a terminal window.
    const open = `mkfifo "$0" && (bash --noprofile --norc -i <"$0" >"$1" 2>&1 & echo $!)`;
    const child = spawn("sh", ["-c", open, pipe, said], { cwd: project, env: environment(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const shell = Number(await new Promise((r) => child.stdout.once("data", (chunk) => r(String(chunk)))));
    const typing = fs.createWriteStream(pipe);
    typing.write(`"${process.execPath}" "${PIXELCHECK}" open ${origin}/shop\necho finished\n`);
    await waitUntil(30_000, () => fs.existsSync(said) && /finished/.test(fs.readFileSync(said, "utf-8")), "the end of the command");
    const pids = [...browsers(), ...daemons().map((d) => d.pid)];
    expect(running(pids)).toHaveLength(2);
    // It stays for the next command: the one that opened it ended long ago.
    await new Promise((r) => setTimeout(r, 3_000));
    expect(running(pids)).toHaveLength(2);

    process.kill(shell, "SIGHUP");
    typing.destroy();
    expect(await leftOf(pids)).toEqual([]);
    expect(daemons()).toEqual([]);
  }, 60_000);

  it("when its time without a command is over", async () => {
    // Three seconds.
    await pixelcheck(["open", `${origin}/shop`], { env: { PIXELCHECK_SESSION_IDLE_MINUTES: "0.05" } });
    const pids = browsers();
    expect(running(pids)).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 3_000));
    expect(await leftOf(pids)).toEqual([]);
  }, 60_000);

  it("and no background program, when it has nothing to do", async () => {
    const child = spawn(process.execPath, [path.resolve("tests/fixtures/daemon/idle.mjs"), project, "1500"], { env: environment(), stdio: ["ignore", "ignore", "ignore", "ipc"] });
    await new Promise((r) => child.once("message", r));
    expect(daemons()).toHaveLength(1);
    const code = await new Promise((r) => child.once("exit", r));
    expect(code).toBe(0);
    expect(daemons()).toEqual([]);
  }, 30_000);

  it.runIf(POSIX)("when a background program that hangs is closed", async () => {
    await pixelcheck(["open", `${origin}/shop`]);
    const [state] = daemons();
    const pids = [...browsers(), state!.pid];
    process.kill(state!.pid, "SIGSTOP");
    const { code, out } = await pixelcheck(["close", "--all"]);
    expect([code, out]).toEqual([0, `Closed the browsers of ${project}.`]);
    expect(await leftOf(pids)).toEqual([]);
  }, 60_000);

  it("when the data folder is deleted under it", async () => {
    await pixelcheck(["open", `${origin}/shop`]);
    const pids = [...browsers(), daemons()[0]!.pid];
    fs.rmSync(path.join(home, "daemon"), { recursive: true });
    expect(await leftOf(pids)).toEqual([]);
  }, 60_000);
});
