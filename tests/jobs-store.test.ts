/**
 * The records of jobs (src/core/jobs/): what is on file, who may read it,
 * and what each side gets when a question, a cancel and an end meet.
 *
 * That a killed writer never leaves half a record is tested with real
 * processes in tests/integration/jobs-killed-writer.test.ts.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/process-identity.js", async (original) => {
  const real = await original<typeof import("../src/core/process-identity.js")>();
  return { ...real, quickState: vi.fn(real.quickState), stillRunning: vi.fn(real.stillRunning) };
});

import { CANCEL_WAIT_MS, Jobs, processJobs, type Job } from "../src/core/jobs/runner.js";
import { reportProgress, reportSpent, reportStarted } from "../src/core/jobs/progress.js";
import { JobError, newJobId, newJobRecord, readJob, saveJob, type JobRecord, type JobReply } from "../src/core/jobs/store.js";
import { ownIdentity, quickState, stillRunning, type ProcessIdentity } from "../src/core/process-identity.js";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-store-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const folder = (id: string): string => path.join(home, "jobs", id);
const file = (id: string): string => path.join(folder(id), "state.json");
const onFile = (id: string): JobRecord => JSON.parse(fs.readFileSync(file(id), "utf8")) as JobRecord;

const reply = (text: string, isError?: boolean): JobReply => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });

/** Work that ends when the test says so, or fails when it is stopped, as a call with a browser does. */
function heldWork(job: Job): { run: Promise<JobReply>; finish: (r: JobReply) => void; act: (fn: () => void) => Promise<void> } {
  let finish!: (r: JobReply) => void;
  let act!: (fn: () => void) => Promise<void>;
  const run = job.run(
    () =>
      new Promise<JobReply>((resolve, reject) => {
        finish = resolve;
        job.signal.addEventListener("abort", () => reject(new Error("Target closed")));
        // What it reports has to come from inside the work.
        const inside: Array<() => void> = [];
        let wake = (): void => {};
        act = (fn) => new Promise((done) => (inside.push(() => (fn(), done())), wake()));
        void (async () => {
          for (;;) {
            await new Promise<void>((r) => (inside.length ? r() : (wake = r)));
            inside.shift()!();
          }
        })();
      }),
  );
  run.catch(() => undefined);
  return { run, finish, act };
}

/** A process that has ended. */
function endedProcess(): ProcessIdentity {
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  // Linux tells a pid of this container by the boot and the namespace; any start does for one that is gone.
  return { pid: pid!, start: ownIdentity().start };
}

function stored(changes: Partial<JobRecord> = {}): JobRecord {
  const record = { ...newJobRecord("run_tests", ownIdentity()), state: "running" as const, ...changes };
  saveJob(record);
  return record;
}

describe("the record", () => {
  it("is written once the call goes on as a job, at every report, and with the reply at the end", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    const work = heldWork(job);
    await work.act(() => reportStarted());
    await work.act(() => reportProgress({ done: 1, total: 4, doing: "running the tests", partial: { passed: 1 } }));
    expect(fs.existsSync(path.join(home, "jobs"))).toBe(false);

    job.keep();
    const { id } = job.view().record;
    expect(onFile(id)).toMatchObject({ id, tool: "run_tests", state: "running", done: 1, total: 4, doing: "running the tests", partial: { passed: 1 }, cost_usd: 0, reply: null, owner: ownIdentity() });

    await work.act(() => reportProgress({ done: 2, partial: { failed: 1 } }));
    await work.act(() => reportSpent(0.25));
    await work.act(() => reportSpent(0.5));
    expect(onFile(id)).toMatchObject({ done: 2, total: 4, partial: { passed: 1, failed: 1 }, cost_usd: 0.75 });

    work.finish(reply("4 passed"));
    await job.ended;
    expect(onFile(id)).toMatchObject({ state: "completed", doing: null, reply: reply("4 passed") });
    expect(fs.readdirSync(folder(id))).toEqual(["state.json"]);
  });

  it.skipIf(process.platform === "win32")("can be read by its user only", () => {
    const { id } = stored();
    expect(fs.statSync(file(id)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(folder(id)).mode & 0o777).toBe(0o700);
  });

  it("is there for nothing but an id of the right form, so no other file can be asked for", async () => {
    fs.writeFileSync(path.join(home, "state.json"), JSON.stringify(newJobRecord("see", ownIdentity())));
    const jobs = new Jobs();
    for (const id of ["..", "../", "", "j-1", "j-9f2c4a1be07d/..", "J-9F2C4A1BE07D", "j-9f2c4a1be07d\n", 7, undefined, ["j-9f2c4a1be07d"]]) {
      await expect(jobs.read(id), String(id)).rejects.toThrow("`job_id` must be the one a reply gave");
      await expect(jobs.cancel(id), String(id)).rejects.toThrow(JobError);
    }
    const missing = newJobId();
    await expect(jobs.read(missing)).rejects.toThrow(`There is no job ${missing}.`);
    await expect(jobs.cancel(missing)).rejects.toThrow(JobError);
    expect(fs.existsSync(path.join(home, "jobs"))).toBe(false);
  });

  it("says so when it is damaged", async () => {
    const { id } = stored();
    fs.writeFileSync(file(id), "");
    await expect(new Jobs().read(id)).rejects.toThrow(`The record of job ${id} is damaged`);
  });

  it("that cannot be written leaves the job known to this process, which says why", async () => {
    // A file where the folder should be.
    const blocked = path.join(home, "blocked");
    fs.writeFileSync(blocked, "");
    vi.stubEnv("AUDIT_JOBS_DIR", blocked);
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    const work = heldWork(job);
    job.keep();
    const { id } = job.view().record;
    expect((await jobs.read(id)).unsaved).toMatch(/ENOTDIR|EEXIST|ENOENT/);
    work.finish(reply("done"));
    await job.ended;
    expect((await jobs.read(id)).record).toMatchObject({ state: "completed", reply: reply("done") });
  });
});

describe("a job whose process is gone", () => {
  it("is interrupted, with what it had, and says so from then on", async () => {
    const partial = { passed: 3, failures: [{ title: "pays", error: "timeout" }] };
    const { id, updated_at } = stored({ owner: endedProcess(), done: 4, total: 9, doing: "running the tests", partial, cost_usd: 0.2 });

    const { record, ownerUnknown } = await new Jobs().read(id);
    expect(record).toMatchObject({ state: "interrupted", done: 4, total: 9, doing: null, partial, cost_usd: 0.2, reply: null, updated_at });
    expect(ownerUnknown).toBe(false);
    expect(onFile(id)).toEqual(record);
    expect((await new Jobs().read(id)).record).toEqual(record);
  });

  it("has its result when it finished while it was being looked at", async () => {
    const { id, ...rest } = stored();
    vi.mocked(quickState).mockImplementationOnce(() => {
      saveJob({ ...rest, id, state: "completed", reply: reply("in time") });
      return "gone";
    });
    expect((await readJob(id)).record).toMatchObject({ state: "completed", reply: reply("in time") });
    expect(onFile(id).state).toBe("completed");
  });

  it("is asked about by several at once, who all get the same", async () => {
    const { id } = stored({ owner: endedProcess(), partial: { passed: 1 } });
    const all = await Promise.all(Array.from({ length: 8 }, () => new Jobs().read(id)));
    for (const { record } of all) expect(record).toEqual(all[0]!.record);
    expect(all[0]!.record.state).toBe("interrupted");
  });

  it("is over for a cancel too: nothing is asked of anyone", async () => {
    const { id } = stored({ owner: endedProcess() });
    const view = await new Jobs().cancel(id);
    expect(view).toMatchObject({ asked: false, record: { state: "interrupted" } });
    expect(fs.readdirSync(folder(id))).toEqual(["state.json"]);
  });

  it("stays running when that cannot be told from here, as for one in another container", async () => {
    vi.mocked(quickState).mockReturnValueOnce("unknown");
    vi.mocked(stillRunning).mockResolvedValueOnce("unknown");
    const { id } = stored();
    const before = fs.readFileSync(file(id), "utf8");
    expect(await new Jobs().read(id)).toMatchObject({ ownerUnknown: true, record: { state: "running" } });
    expect(fs.readFileSync(file(id), "utf8")).toBe(before);
  });
});

describe("a job that is over", () => {
  const ends: Array<[JobRecord["state"], (job: Job, work: ReturnType<typeof heldWork>) => unknown]> = [
    ["completed", (_job, work) => work.finish(reply("fine"))],
    ["failed", (_job, work) => work.finish(reply("it broke", true))],
    ["cancelled", (job) => job.cancel()],
    ["interrupted", (job) => job.interrupt()],
  ];

  it.each(ends)("never changes again: %s", async (state, end) => {
    const jobs = new Jobs();
    const job = jobs.begin("audit_url");
    const work = heldWork(job);
    job.keep();
    const { id } = job.view().record;
    end(job, work);
    await job.ended;
    expect(onFile(id).state).toBe(state);
    const before = fs.readFileSync(file(id), "utf8");

    await job.interrupt();
    job.cancel();
    job.started();
    job.progress({ done: 99, partial: { late: true } });
    job.spent(1);
    work.finish(reply("late"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await jobs.cancel(id)).toMatchObject({ asked: false, record: { state } });
    expect(await new Jobs().cancel(id)).toMatchObject({ asked: false, record: { state } });
    await jobs.stopAll();
    expect(fs.readFileSync(file(id), "utf8")).toBe(before);
    expect(job.view().record).toEqual(JSON.parse(before));
  });

  it("has the error as its reply when the work threw", async () => {
    const job = new Jobs().begin("diagnose");
    const failing = job.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("no browser");
    });
    job.keep();
    await expect(failing).rejects.toThrow("no browser");
    const { record } = await readJob(job.view().record.id);
    expect(record).toMatchObject({ state: "failed", reply: { isError: true, content: [{ type: "text", text: "no browser" }] } });
  });
});

describe("a cancel", () => {
  it("answers when the work has stopped, and says until then that it is stopping", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("audit_url");
    let stopped!: () => void;
    const running = job.run(async () => {
      reportStarted();
      await new Promise<void>((resolve) => job.signal.addEventListener("abort", () => (stopped = resolve)));
      return reply("Target closed", true);
    });
    job.keep();
    const { id } = job.view().record;
    const cancelling = jobs.cancel(id);
    expect(await jobs.read(id)).toMatchObject({ record: { state: "running", doing: "stopping" } });
    // A second cancel waits for the same end.
    const second = jobs.cancel(id);
    stopped();
    expect(await cancelling).toMatchObject({ asked: true, record: { state: "cancelled", doing: null, reply: null } });
    expect(await second).toMatchObject({ asked: true, record: { state: "cancelled" } });
    await running;
  });

  it("does not wait longer than it was told to for work that goes on", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    void job.run(() => (reportStarted(), new Promise<JobReply>(() => {})));
    job.keep();
    expect(await jobs.cancel(job.view().record.id, 30)).toMatchObject({ asked: true, record: { state: "running", doing: "stopping" } });
    expect(CANCEL_WAIT_MS).toBeLessThan(45_000);
  });

  it("that meets a result which is already there changes nothing", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    const work = heldWork(job);
    job.keep();
    const { id } = job.view().record;
    work.finish(reply("4 passed"));
    await work.run;
    expect(await jobs.cancel(id)).toMatchObject({ asked: false, record: { state: "completed", reply: reply("4 passed") } });
  });

  it("drops a result that comes in after it", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("diagnose");
    let finish!: (r: JobReply) => void;
    void job.run(() => new Promise<JobReply>((resolve) => (finish = resolve)));
    job.keep();
    const cancelling = jobs.cancel(job.view().record.id);
    finish(reply("health 40: the page did not load"));
    expect(await cancelling).toMatchObject({ asked: true, record: { state: "cancelled", reply: null } });
  });

  it("reaches a job of another process, which finds the request within a second", async () => {
    const theirs = new Jobs();
    const job = theirs.begin("audit_url");
    const work = heldWork(job);
    job.keep();
    await work.act(() => reportProgress({ done: 2, total: 40, partial: { actions: [{ type: "click" }] } }));
    const { id } = job.view().record;

    const started = performance.now();
    const view = await new Jobs().cancel(id);
    expect(view).toMatchObject({ asked: true, record: { state: "cancelled", done: 2, partial: { actions: [{ type: "click" }] } } });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(job.signal.aborted).toBe(true);
  });
});

describe("waiting for a job to end", () => {
  it.each([
    ["of this process", true],
    ["of another", false],
  ])("ends with the job: one %s", async (_which, own) => {
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    const work = heldWork(job);
    job.keep();
    const { id } = job.view().record;
    const asking = own ? jobs : new Jobs();
    const now = await asking.read(id);
    expect(now.record.state).toBe("queued");
    const waiting = asking.read(id, 30_000);
    setTimeout(() => work.finish(reply("4 passed")), 50);
    expect((await waiting).record).toMatchObject({ state: "completed", reply: reply("4 passed") });
  });

  it("ends after the time asked for", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("run_tests");
    const work = heldWork(job);
    job.keep();
    const { id } = job.view().record;
    for (const asking of [jobs, new Jobs()]) {
      const started = performance.now();
      expect((await asking.read(id, 60)).record.state).toBe("queued");
      expect(performance.now() - started).toBeGreaterThanOrEqual(55);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
    work.finish(reply("done"));
    await job.ended;
  });
});

describe("the end of the process", () => {
  it("writes interrupted at once, before the work has stopped", async () => {
    const jobs = new Jobs();
    const job = jobs.begin("audit_url");
    let stopped!: () => void;
    void job.run(async () => {
      await new Promise<void>((resolve) => job.signal.addEventListener("abort", () => (stopped = resolve)));
      return reply("late");
    });
    job.keep();
    const { id } = job.view().record;
    let done = false;
    const stopping = jobs.stopAll().then(() => (done = true));
    expect(onFile(id).state).toBe("interrupted");
    expect(job.signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    stopped();
    await stopping;
    expect(onFile(id)).toMatchObject({ state: "interrupted", reply: null });
  });
});

it("processJobs() is one set for the whole process", () => {
  expect(processJobs()).toBe(processJobs());
});
