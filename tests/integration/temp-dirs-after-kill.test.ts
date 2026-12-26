/**
 * The temporary folders of a killed process are deleted by the next start.
 *
 * A child process makes one folder of every kind, two of them by launching
 * a real browser, and is killed with SIGKILL, so none of its own clean-up
 * runs. The MCP server is then started in the same places and must delete
 * them, and must leave those of a second child that is still running.
 *
 * Uses dist/ (`npm run build` first) and real Chromium. The children and
 * the server get a temporary folder of their own, so nothing else on the
 * machine is looked at.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

let work: string;
let temp: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` first.`);
  work = fs.mkdtempSync(path.join(os.tmpdir(), "after-kill-"));
  temp = path.join(work, "tmp");
  fs.mkdirSync(temp);
});

afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const ended = new Promise((r) => c.once("exit", r));
    c.kill("SIGKILL");
    await ended;
  }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function env(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    PIXELCHECK_HOME: path.join(work, "home"),
    PIXELCHECK_LOG_LEVEL: "error",
  };
}

/** A process that owns one folder of every kind. Resolves with them once they are all there. */
async function owner(): Promise<{ child: ChildProcess; dirs: string[] }> {
  const before = new Set(everything());
  const url = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);
  const script = `
    import { createRequire } from "node:module";
    const { chromium } = createRequire(${url("package.json")})("playwright");
    const { launchWithBrowserAutoInstall } = await import(${url("dist/core/browser-install.js")});
    const { createOwnedTempDir } = await import(${url("dist/core/temp-dir.js")});
    createOwnedTempDir("pixelcheck-profile-");
    createOwnedTempDir("pixelcheck-download-");
    createOwnedTempDir(".benchmark-tmp-", ${JSON.stringify(work)});
    const browser = await launchWithBrowserAutoInstall((args) => chromium.launch({ headless: true, args }));
    process.stdout.write("ready");
    setInterval(() => browser.isConnected(), 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: env(),
    cwd: work,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    let err = "";
    child.stderr!.on("data", (d) => (err += d));
    child.stdout!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`the owner exited with ${code}: ${err.slice(-1500)}`)));
  });
  return { child, dirs: everything().filter((d) => !before.has(d)) };
}

/** Every temporary folder now there, of any kind PixelCheck makes. */
function everything(): string[] {
  const kinds = /^(pixelcheck-|playwright[-_]|\.benchmark-tmp-)/;
  return [temp, work].flatMap((parent) =>
    fs.readdirSync(parent).filter((n) => kinds.test(n)).map((n) => path.join(parent, n)),
  );
}

function kindsOf(dirs: string[]): string[] {
  return dirs.map((d) => path.basename(d).replace(/-[^-]*$/, "")).sort();
}

describe("the temporary folders of a killed process", () => {
  it("are all deleted by the next server start, and a running process keeps its own", async () => {
    const killed = await owner();
    expect(kindsOf(killed.dirs)).toEqual([
      ".benchmark-tmp",
      "pixelcheck-download",
      "pixelcheck-profile",
      "playwright-artifacts",
      "playwright_chromiumdev_profile",
    ]);
    const alive = await owner();
    expect(alive.dirs).toHaveLength(5);

    const ended = new Promise((r) => killed.child.once("exit", r));
    killed.child.kill("SIGKILL");
    await ended;
    expect(killed.dirs.filter((d) => fs.existsSync(d))).toEqual(killed.dirs);

    // Started at once, while the killed process's browser may still be closing.
    const server = spawn(process.execPath, [SERVER_ENTRY], { env: env(), cwd: work, stdio: ["pipe", "ignore", "ignore"] });
    children.push(server);
    await expect.poll(() => killed.dirs.filter((d) => fs.existsSync(d)), { timeout: 15_000, interval: 100 }).toEqual([]);

    // Still none a while later, so nothing wrote them again.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(everything().sort()).toEqual(alive.dirs.sort());
  }, 60_000);
});
