/**
 * What a command makes of the background program's answers. Above all: a
 * command that may have been done is never sent a second time.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identityOf } from "../src/core/process-identity.js";
import { getPackageVersion } from "../src/core/version.js";
import { callDaemon, stopDaemons } from "../src/daemon/client.js";
import { daemonFolder, daemonPlace, makePrivateFolder, newSocket, readState, writeState, type DaemonPlace } from "../src/daemon/place.js";
import { readLine, type DaemonRequest } from "../src/daemon/protocol.js";

let dir: string;
let place: DaemonPlace;
let programs: net.Server[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-client-"));
  vi.stubEnv("PIXELCHECK_HOME", path.join(dir, "home"));
  place = daemonPlace(dir);
  makePrivateFolder(daemonFolder());
});
afterEach(async () => {
  await Promise.all(programs.map((p) => new Promise((done) => p.close(done))));
  programs = [];
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for the background program of `at`; `answer` gives its line, null to end without one, or a promise to say nothing. */
async function program(answer: (request: DaemonRequest, nth: number) => unknown, who = { pid: process.pid, start: null as string | null }, at = place) {
  const asked: DaemonRequest[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    void readLine(socket).then((line) => {
      asked.push(JSON.parse(line) as DaemonRequest);
      const said = answer(asked.at(-1)!, asked.length);
      if (said instanceof Promise) return;
      if (said === null) socket.destroy();
      else socket.end(`${JSON.stringify(said)}\n`);
    }, () => {});
  });
  const state = { ...who, version: "1.0.0", socket: newSocket(at), token: "the program's token", root: at.root };
  await new Promise<void>((ready) => server.listen(state.socket, ready));
  programs.push(server);
  writeState(at.state, state);
  return asked;
}
const REPLY = { content: [{ type: "text", text: "done" }] };
const click = (start = true) => callDaemon(place, "act", { selector: "#buy" }, { start });

describe("a command", () => {
  it("shows the program's token and its own version, and gives the reply", async () => {
    const asked = await program(() => ({ reply: REPLY }));
    expect(await click()).toEqual({ reply: REPLY, lost: false });
    expect(asked).toEqual([expect.objectContaining({ op: "call", tool: "act", args: { selector: "#buy" }, token: "the program's token", version: getPackageVersion(), pid: process.pid })]);
  });

  it("is not sent again when the program ends while it works on it", async () => {
    const asked = await program(() => null);
    await expect(click()).rejects.toMatchObject({ name: "DaemonError", code: "ended", message: expect.stringContaining("it is not known whether the command was done") });
    expect(asked).toHaveLength(1);
  });

  it("is sent to the next program when the first one says that it did not do it", async () => {
    const asked = await program((_request, nth) => (nth === 1 ? { leaving: true } : { reply: REPLY }));
    expect(await click()).toEqual({ reply: REPLY, lost: false });
    expect(asked).toHaveLength(2);
  });

  it("gives up when every program gives way to another command", async () => {
    const asked = await program(() => ({ leaving: true }));
    await expect(click()).rejects.toMatchObject({ code: "not_started", message: expect.stringContaining("Run them one after another") });
    expect(asked).toHaveLength(5);
  });

  it("ends with the program's own words when it is refused", async () => {
    await program(() => ({ refused: "settings_changed", message: "HTTPS_PROXY is not set as when the browser was opened." }));
    await expect(click()).rejects.toMatchObject({ code: "settings_changed", message: "HTTPS_PROXY is not set as when the browser was opened." });
  });

  it("that starts no program says whether there had been one", async () => {
    expect(await click(false)).toEqual({ reply: null, lost: false });
    writeState(place.state, { pid: process.pid, start: null, version: "1.0.0", socket: newSocket(place), token: "t", root: dir });
    expect(await click(false)).toEqual({ reply: null, lost: true });
  });

  it("says why the program could not be started", async () => {
    const gone = daemonPlace(path.join(dir, "no-such-folder"));
    await expect(callDaemon(gone, "see", {}, { start: true })).rejects.toMatchObject({ code: "not_started", message: expect.stringMatching(/could not be started: .*ENOENT/) });
  });
});

describe("ending all programs", () => {
  it("names the projects whose program ran, and forgets one that was gone already", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await once(child, "spawn");
      const asked = await program(() => {
        child.kill("SIGKILL");
        return { stopped: true };
      }, await identityOf(child.pid!));
      const other = daemonPlace(path.join(dir, "other"));
      writeState(other.state, { pid: 2 ** 30, start: null, version: "1.0.0", socket: newSocket(other), token: "t", root: other.root });
      expect(await stopDaemons()).toEqual({ closed: [dir], unsure: [] });
      expect(asked.map((r) => r.op)).toEqual(["stop"]);
      expect([readState(place.state), readState(other.state)]).toEqual([null, null]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not wait for one that never answers and cannot be looked up, and keeps its record", async () => {
    // A record without a start time: the pid is in use, by whom cannot be told.
    const asked = await program(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const ending = stopDaemons();
      await vi.waitUntil(() => asked.length === 1, { interval: 1 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await ending).toEqual({ closed: [], unsure: [dir] });
    } finally {
      vi.useRealTimers();
    }
    expect(readState(place.state)).toMatchObject({ root: dir });
  });
});
