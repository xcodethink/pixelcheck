/** When the background program closes a browser, and when it ends. */
import { beforeEach, describe, expect, it } from "vitest";

import { DAEMON_IDLE_MS, Lifecycle } from "../src/daemon/lifecycle.js";

const A = { pid: 11, start: "epoch/1" };
const B = { pid: 12, start: "epoch/2" };

let now: number;
let sessions: string[];
let there: number[];
let reachable: boolean;
let ended: string[];
let closed: string[];
let closing: Promise<unknown>;
let life: Lifecycle;

beforeEach(() => {
  now = 1_000;
  sessions = [];
  there = [A.pid, B.pid];
  reachable = true;
  ended = [];
  closed = [];
  closing = Promise.resolve();
  life = new Lifecycle({
    idleMs: DAEMON_IDLE_MS,
    sessions: () => sessions,
    closeSession: (name) => {
      closed.push(name);
      return closing.then(() => (sessions = sessions.filter((s) => s !== name)));
    },
    isThere: ({ pid }) => there.includes(pid),
    reachable: () => reachable,
    end: (why) => ended.push(why),
    now: () => now,
  });
});

const hour = (): void => void (now += DAEMON_IDLE_MS);

describe("an unused program", () => {
  it("ends after an hour, not before", () => {
    now += DAEMON_IDLE_MS - 1;
    life.look();
    expect(ended).toEqual([]);
    now += 1;
    life.look();
    expect(ended).toEqual(["it was not used"]);
  });

  it("counts the hour from the end of the last call", () => {
    const done = life.callBegins();
    hour();
    life.look();
    done();
    life.look();
    expect(ended).toEqual([]);
    hour();
    life.look();
    expect(ended).toHaveLength(1);
  });

  it("stays while a session is open: that has its own limit", () => {
    sessions = ["default"];
    hour();
    life.look();
    expect(ended).toEqual([]);
  });
});

describe("a terminal that is closed", () => {
  it("ends the program when it was the only one", () => {
    sessions = ["default"];
    life.usedBy(A, "default");
    life.look();
    expect(ended).toEqual([]);
    there = [];
    life.look();
    expect(ended).toEqual(["the terminals it was used from are gone"]);
  });

  it("closes only its own sessions while another terminal is there", async () => {
    sessions = ["one", "two"];
    life.usedBy(A, "one");
    life.usedBy(B, "two");
    there = [B.pid];
    life.look();
    await Promise.resolve();
    expect(closed).toEqual(["one"]);
    expect(ended).toEqual([]);
  });

  it("leaves a session that another terminal has used too", () => {
    sessions = ["default"];
    life.usedBy(A, "default");
    life.usedBy(B, "default");
    there = [B.pid];
    life.look();
    expect(closed).toEqual([]);
  });

  it("closes nothing when it is not known where a command came from", () => {
    sessions = ["default"];
    life.usedBy(A, "default");
    life.usedBy(null, "default");
    there = [];
    life.look();
    expect([closed, ended]).toEqual([[], []]);
  });

  it("asks once for a session that takes long to close", () => {
    closing = new Promise(() => undefined);
    sessions = ["one"];
    life.usedBy(A, "one");
    life.usedBy(B);
    there = [B.pid];
    life.look();
    life.look();
    expect(closed).toEqual(["one"]);
  });

  it("forgets the terminals of a closed session, so that its name can be used from another", async () => {
    sessions = ["one"];
    life.usedBy(A, "one");
    life.usedBy(B);
    there = [B.pid];
    life.look();
    await new Promise((resolve) => setImmediate(resolve));
    sessions = ["one"];
    life.usedBy(B, "one");
    life.look();
    expect(closed).toEqual(["one"]);
  });

  it("tries again when a session could not be closed", async () => {
    closing = Promise.reject(new Error("a person has it"));
    sessions = ["one"];
    life.usedBy(A, "one");
    life.usedBy(B);
    there = [B.pid];
    life.look();
    await new Promise((resolve) => setImmediate(resolve));
    life.look();
    expect(closed).toEqual(["one", "one"]);
  });
});

it("ends when no command can find it, also with a session open", () => {
  sessions = ["default"];
  reachable = false;
  life.look();
  expect(ended).toEqual(["no command can find it any more"]);
});

describe("busy", () => {
  it("is a session or a running call", () => {
    expect(life.busy).toBe(false);
    const done = life.callBegins();
    expect(life.busy).toBe(true);
    done();
    expect(life.busy).toBe(false);
    sessions = ["default"];
    expect(life.busy).toBe(true);
  });
});
