/**
 * Audits the calling AI does itself: what the brief says, what is recorded
 * of each step, which verdicts are taken, and the report's contents.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beginAudit, briefOf, MIN_STEPS, sitesFor, verdictFormat, type AuditRequest } from "../src/core/caller-audit/brief.js";
import { recordStep, type RecordedCall, type RecordedResult } from "../src/core/caller-audit/recorder.js";
import {
  AUDIT_IDLE_MS,
  AUDIT_MAX_STEPS,
  auditDir,
  auditForStep,
  auditIdOf,
  CallerAuditError,
  readAudit,
  refuseExpired,
  saveAudit,
  sessionOf,
  type CallerAudit,
} from "../src/core/caller-audit/store.js";
import { auditRunOf, checkVerdict, copyEvidence, exploreName } from "../src/core/caller-audit/verdict.js";
import { DIMENSION_GUIDE } from "../src/core/dimension-guide.js";
import { AnswerError } from "../src/core/judgement/answer.js";
import { AuditBriefSchema, AuditRunSchema } from "../src/core/result-schema.js";
import { SiteScope } from "../src/core/session/site-scope.js";
import { PersonaSchema, ScoringDimensionEnum } from "../src/core/types.js";

const PERSONA = PersonaSchema.parse({
  id: "us-desktop",
  display_name: "US desktop",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "America/New_York",
  device_class: "desktop",
  viewport: { width: 1280, height: 800 },
  payment_tier: "free",
  proxy_env: "SECRET_PROXY",
  mental_model: "Wants the price first.",
  critical_concerns: ["price"],
  test_credentials: { email: "tester@example.com", password: "hunter2-secret" },
});

let home: string;
let shots: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "caller-audit-")));
  shots = path.join(home, "shots");
  fs.mkdirSync(shots);
  vi.stubEnv("PIXELCHECK_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const start = (over: Partial<AuditRequest> = {}, now?: Date): CallerAudit =>
  beginAudit({ tool: "audit_url", url: "https://shop.example/", persona: PERSONA, ...over }, now);

let shotCount = 0;
function result(over: Partial<RecordedResult> = {}): RecordedResult {
  const file = path.join(shots, `shot-${shotCount++}.png`);
  fs.writeFileSync(file, `picture ${file}`);
  return {
    status: "ok",
    url_final: "https://shop.example/",
    title: "Shop",
    duration_ms: 100,
    console: { errors: [] },
    screenshot: { path: file, sha256: "a".repeat(64) },
    ...over,
  };
}

const SEE: RecordedCall = { tool: "see", url: "https://shop.example/" };

/** The audit with a step recorded for each result. */
async function walked(audit: CallerAudit, ...results: RecordedResult[]): Promise<CallerAudit> {
  for (const r of results) await recordStep(readAudit(audit.id), SEE, r);
  return readAudit(audit.id);
}

const scoresFor = (audit: CallerAudit, score = 7) => audit.dimensions.map((dimension) => ({ dimension, score, reason: "Seen." }));
const issue = (step: string, over: Record<string, unknown> = {}) => ({
  step,
  severity: "medium",
  description: "The button is cut off",
  recommendation: "Give it room",
  ...over,
});

function problemsOf(audit: CallerAudit, verdict: unknown): string {
  try {
    checkVerdict(audit, verdict);
  } catch (err) {
    expect(err).toBeInstanceOf(AnswerError);
    return (err as Error).message;
  }
  throw new Error("the verdict was taken");
}

describe("the brief", () => {
  it("has the form its schema says, for both tools", () => {
    for (const audit of [start(), start({ tool: "explore_url", goal: "find the price", success_criteria: ["price seen"], max_actions: 5 })]) {
      expect(AuditBriefSchema.strict().safeParse(briefOf(audit)).error).toBeUndefined();
    }
  });

  it("opens nothing and keeps the persona's test account and proxy to itself", () => {
    const audit = start();
    const everything = JSON.stringify(briefOf(audit)) + fs.readFileSync(path.join(auditDir(audit.id), "state.json"), "utf8");
    expect(everything).not.toMatch(/hunter2|tester@example\.com|SECRET_PROXY/);
    expect(fs.readdirSync(auditDir(audit.id))).toEqual(["state.json"]);
  });

  it("does not repeat a password or a token from the address", () => {
    const brief = JSON.stringify(briefOf(start({ url: "https://me:hunter2@shop.example/?token=abcdef123456" })));
    expect(brief).not.toMatch(/hunter2|abcdef123456/);
  });

  it("explains every dimension by what to look for and its two ends", () => {
    expect(Object.keys(DIMENSION_GUIDE).sort()).toEqual([...ScoringDimensionEnum.options].sort());
    for (const guide of Object.values(DIMENSION_GUIDE)) {
      for (const text of [guide.what_to_look_for, guide["0"], guide["10"]]) expect(text.length).toBeGreaterThan(15);
    }
    for (const d of briefOf(start()).dimensions) expect(d).toMatchObject(DIMENSION_GUIDE[d.id as keyof typeof DIMENSION_GUIDE]);
  });

  it("leaves script errors to PixelCheck and an explorer's criteria to the AI", () => {
    expect(start().criteria).toEqual([{ id: "page_loads", description: "Page loads without script errors", decided_by: "pixelcheck" }]);
    expect(start({ tool: "explore_url", goal: "find the price" }).criteria).toEqual([{ id: "goal_met", description: "find the price", decided_by: "you" }]);
    expect(start({ tool: "explore_url", goal: "g", success_criteria: ["a", "b"] }).criteria.map((c) => c.id)).toEqual(["c0", "c1"]);
  });

  it("asks for criteria only when some are the AI's to decide", () => {
    expect(verdictFormat(start())).toMatchObject({ required: ["scores", "issues"] });
    expect(verdictFormat(start({ tool: "explore_url", goal: "g" }))).toMatchObject({ required: ["scores", "issues", "criteria"] });
  });

  it("limits an exploration to its max_actions, but never below a walk", () => {
    expect(start({ tool: "explore_url", goal: "g", max_actions: 7 }).max_steps).toBe(7);
    expect(start({ tool: "explore_url", goal: "g", max_actions: 1 }).max_steps).toBe(MIN_STEPS);
    expect(start().max_steps).toBe(AUDIT_MAX_STEPS);
  });

  it("lists the steps so far when the walk has begun", async () => {
    const audit = await walked(start(), result(), result({ status: "error", error: "No element matches", screenshot: null }));
    expect(briefOf(audit).steps).toEqual([
      { id: "s1", tool: "see", did: ["open https://shop.example/"], status: "ok", screenshot: true },
      { id: "s2", tool: "see", did: ["open https://shop.example/"], status: "error", screenshot: false },
    ]);
  });
});

describe("the sites of an audit", () => {
  it.each([
    ["https://shop.example/a", ["*.shop.example"]],
    ["https://www.shop.example/", ["*.shop.example"]],
    ["https://shop.example.:8443/", ["*.shop.example"]],
    ["http://localhost:5173/", ["localhost:5173"]],
    ["http://localhost/", ["localhost:80"]],
    ["https://127.0.0.1/", ["127.0.0.1:443"]],
    ["http://[::1]:3000/", ["[::1]:3000"]],
    ["http://app.localhost:3000/", ["app.localhost:3000"]],
  ])("%s", (url, sites) => {
    expect(sitesFor(url)).toEqual(sites);
    // The walk's own first page has to open.
    expect(new SiteScope(sites).allows(url)).toBe(true);
  });

  it("do not include another port of this machine", () => {
    expect(new SiteScope(sitesFor("http://localhost:5173/")).allows("http://localhost:8080/")).toBe(false);
  });
});

describe("the stored audit", () => {
  it("is private, and its session's name leads back to it", () => {
    const audit = start();
    expect(audit.id).toMatch(/^[0-9a-f]{16}$/);
    expect(auditIdOf(sessionOf(audit.id))).toBe(audit.id);
    expect(auditIdOf("audit-of-my-shop")).toBeUndefined();
    if (process.platform !== "win32") {
      expect(fs.statSync(auditDir(audit.id)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(auditDir(audit.id), "state.json")).mode & 0o777).toBe(0o600);
    }
  });

  it.each(["../../etc", "", "0123456789ABCDEF", "0123456789abcde", 7, null])("refuses the id %j", (id) => {
    expect(() => readAudit(id)).toThrow(CallerAuditError);
    expect(() => readAudit(id)).toThrow("16 characters");
  });

  it("says so when there is no such audit", () => {
    expect(() => readAudit("0123456789abcdef")).toThrow("There is no audit 0123456789abcdef");
  });

  it("is over two hours after its last call, and says where its steps are", async () => {
    const began = new Date("2026-01-01T10:00:00Z");
    const audit = start({}, began);
    const later = new Date(began.getTime() + AUDIT_IDLE_MS - 1);
    expect(auditForStep(audit.id, later).id).toBe(audit.id);
    await recordStep(audit, SEE, result(), {}, later);
    const walkedOn = new Date(later.getTime() + AUDIT_IDLE_MS - 1);
    // Each call gives it another two hours.
    expect(() => refuseExpired(readAudit(audit.id), walkedOn)).not.toThrow();
    const over = new Date(later.getTime() + AUDIT_IDLE_MS);
    expect(() => auditForStep(audit.id, over)).toThrow(/is over: nothing was done for 120 min.*No report was written\. What it recorded \(1 step\) is in .*Call audit_url with a url to start again/s);
  });

  it("takes no more steps than it may, and none after its report", async () => {
    const audit = start({ tool: "explore_url", goal: "g", max_actions: 2 });
    await walked(audit, result(), result());
    expect(() => auditForStep(audit.id)).toThrow("all of its 2 steps");
    const other = start();
    saveAudit({ ...other, reported: { at: new Date().toISOString(), result: {} } });
    expect(() => auditForStep(other.id)).toThrow("takes no more steps");
  });
});

describe("a recorded step", () => {
  it("has a copy of the screenshot, the address without its secrets, and what went wrong", async () => {
    const audit = start();
    const shown = result({
      url_final: "https://shop.example/cart?token=abcdef123456",
      console: {
        errors: [
          { type: "pageerror", text: "boom" },
          { type: "error", text: "404" },
        ] as never,
      },
      diagnostics: { network: { failure_count: 1, requests: [{ status: 200 }, { status: 404 }, { status: null }] } },
      page_problem: { kind: "blank" } as never,
    });
    const step = await recordStep(audit, SEE, shown);
    expect(step).toMatchObject({ id: "s1", screenshot: "s1.png", page_errors: 1, failed_requests: 2, page_problem: "blank", status: "ok" });
    expect(step!.url).not.toContain("abcdef123456");
    expect(fs.readFileSync(path.join(auditDir(audit.id), "s1.png"), "utf8")).toBe(fs.readFileSync(shown.screenshot!.path, "utf8"));
  });

  it("says what was done, and never what was typed", async () => {
    const steps = [
      { type: "fill", selector: "#password", value: "hunter2-secret" },
      { type: "type", selector: "#note", text: "my private note" },
      { type: "press", key: "Enter", selector: "#password" },
      { type: "goto", url: "https://me:hunter2@shop.example/next" },
      { type: "click", selector: "#pay" },
      { type: "wait", ms: 200 },
    ];
    const step = await recordStep(start(), { tool: "act", steps, mocks: [{ url: "**/api" }], zoom: { selector: "#x" } }, result());
    expect(step!.did).toEqual([
      "fill #password",
      "type #note",
      "press Enter in #password",
      expect.stringMatching(/^goto https:\/\/.*shop\.example\/next$/),
      "click #pay",
      "wait 200 ms",
      "close-up",
      "with answers replaced by mocks",
    ]);
    expect(JSON.stringify(readAudit(auditIdOf(sessionOf(fs.readdirSync(path.join(home, "audits"))[0]!))!))).not.toMatch(/hunter2|private note/);
  });

  it("says how wide the window was, and when the page in it is wider", async () => {
    const audit = start();
    const phone = { ...SEE, viewport: { width: 390, height: 844 } };
    const layout = { viewport_width: 390, scroll_width: 924, horizontal_overflow: true };
    expect((await recordStep(audit, phone, result({ layout })))!.did).toEqual(["open https://shop.example/", "window of 390x844", "page 924 px wide in a window of 390 px"]);
    // A later call in the same window gives no size, and the page is still too wide for it.
    expect((await recordStep(audit, { tool: "see" }, result({ layout })))!.did).toEqual(["page 924 px wide in a window of 390 px"]);
    expect((await recordStep(audit, SEE, result({ layout: { viewport_width: 390, scroll_width: 390, horizontal_overflow: false } })))!.did).toEqual(["open https://shop.example/"]);
  });

  it("is not added once the verdict was taken", async () => {
    const audit = start();
    saveAudit({ ...audit, reported: { at: new Date().toISOString(), result: {} } });
    expect(await recordStep(audit, SEE, result())).toBeUndefined();
    expect(readAudit(audit.id).steps).toEqual([]);
  });

  it("keeps why the browser was another one, and the sites the call opened it with", async () => {
    const audit = await walked(start(), result());
    await recordStep(audit, SEE, result(), { sites: ["*.shop.example", "pay.example"], interruption: "The browser had stopped." });
    expect(readAudit(audit.id)).toMatchObject({ sites: ["*.shop.example", "pay.example"], interruptions: ["Before s2: The browser had stopped."] });
  });
});

describe("a verdict", () => {
  it("needs a walk of at least two steps with a screenshot", async () => {
    const audit = await walked(start(), result(), result({ screenshot: null }));
    expect(problemsOf(audit, { scores: scoresFor(audit), issues: [] })).toMatch(/1 step with a screenshot, and a verdict needs at least 2/);
  });

  it("is refused for an issue without a step and for one with a step that never was, and names both", async () => {
    const audit = await walked(start(), result(), result(), result({ screenshot: null }));
    const { step: _none, ...without } = issue("s1");
    const text = problemsOf(audit, { scores: scoresFor(audit), issues: [issue("s1"), without, issue("s9"), issue("s3")] });
    expect(text).toContain("The verdict was not used, and no report was written.");
    expect(text).toContain("`issues[1].step` is required but was not given.");
    expect(text).toContain('`issues[2].step`: there is no step "s9". The steps with a screenshot are s1, s2.');
    expect(text).toContain("`issues[3].step`: s3 has no screenshot");
    expect(text).not.toContain("issues[0]");
  });

  it("scores every dimension once, or says that it cannot", async () => {
    const audit = await walked(start(), result(), result());
    const [first, second, third, ...rest] = scoresFor(audit);
    const text = problemsOf(audit, {
      scores: [first, first, { ...second, cannot_tell: true }, { dimension: third!.dimension, reason: "Did not look." }, ...rest.slice(1)],
      issues: [],
    });
    expect(text).toContain(`\`scores[1]\` scores \`${first!.dimension}\` a second time.`);
    expect(text).toContain("`scores[2]` has a score and cannot_tell");
    expect(text).toContain(`\`${third!.dimension}\` needs a score from 0 to 10, or cannot_tell: true`);
    expect(text).toContain(`\`scores\` has no entry for \`${rest[0]!.dimension}\`.`);
  });

  it("keeps what could not be told out of the average, with its reason", async () => {
    const audit = await walked(start(), result(), result());
    const scores = scoresFor(audit, 8).map((s, i) => (i === 0 ? { dimension: s.dimension, cannot_tell: true, reason: "No task was tried." } : s));
    const checked = checkVerdict(audit, { scores, issues: [] });
    expect(checked.not_scored).toEqual([{ dimension: audit.dimensions[0], reason: "No task was tried." }]);
    const run = auditRunOf(audit, checked, { runId: "r", pictures: new Map() });
    expect(run.results[0]!.overall_score).toBe(8);
    expect(run.results[0]!.scores).toHaveLength(audit.dimensions.length - 1);
  });

  it("does not decide whether scripts failed: what was recorded does", async () => {
    const failing = await walked(start(), result(), result({ console: { errors: [{ type: "pageerror", text: "boom" }] as never } }));
    const said = { scores: scoresFor(failing), issues: [], criteria: [{ id: "page_loads", met: true, reason: "Looked fine." }] };
    expect(checkVerdict(failing, said)).toMatchObject({
      criteria_met: [],
      criteria_missed: ["page_loads"],
      overruled: [expect.stringContaining("scripts of the page failed at s2")],
    });
    const fine = await walked(start(), result(), result());
    expect(checkVerdict(fine, { scores: scoresFor(fine), issues: [] })).toMatchObject({ criteria_met: ["page_loads"], overruled: [] });
  });

  it("answers each criterion of an exploration", async () => {
    const audit = await walked(start({ tool: "explore_url", goal: "g", success_criteria: ["a", "b"] }), result(), result());
    const scores = scoresFor(audit);
    expect(problemsOf(audit, { scores, issues: [], criteria: [{ id: "c0", met: true, reason: "Yes." }] })).toContain("`criteria` has no entry for `c1`.");
    const criteria = [
      { id: "c0", met: true, reason: "Yes." },
      { id: "c1", met: false, reason: "No." },
    ];
    expect(checkVerdict(audit, { scores, issues: [], criteria })).toMatchObject({
      criteria_met: ["c0"],
      criteria_missed: ["c1"],
      criteria: [{ description: "a", met: true, reason: "Yes." }, { description: "b", met: false, reason: "No." }],
    });
  });

  it("counts an issue given twice once", async () => {
    const audit = await walked(start(), result(), result());
    expect(checkVerdict(audit, { scores: scoresFor(audit), issues: [issue("s1"), issue("s1")] }).issues).toHaveLength(1);
  });
});

describe("the run a verdict becomes", () => {
  it("of an exploration is called after its goal, which says when it was cut", () => {
    expect(exploreName("Buy a plan")).toBe("MCP explore: Buy a plan");
    expect(exploreName("Find the price of the yearly plan and see whether it can be cancelled")).toBe("MCP explore: Find the price of the yearly plan and s…");
  });

  it("has the form of every audit, with a picture for each issue in the report's folder", async () => {
    const audit = await walked(start(), result(), result({ status: "error", error: "No element matches" }));
    const checked = checkVerdict(audit, { scores: scoresFor(audit), issues: [issue("s2", { severity: "critical", dimension: "completion" })] });
    const runDir = path.join(home, "report");
    const pictures = await copyEvidence(audit, runDir);
    const run = auditRunOf(audit, checked, { runId: "run-1", pictures });
    expect(AuditRunSchema.safeParse(JSON.parse(JSON.stringify(run))).error).toBeUndefined();
    const unit = run.results[0]!;
    expect(unit.issues[0]!.screenshot).toBe(path.join(runDir, "steps", "s2.png"));
    expect(fs.existsSync(unit.issues[0]!.screenshot!)).toBe(true);
    expect(run).toMatchObject({ judged_by: "caller", summary: { total: 1, fail: 1, critical_issues: 1, total_cost_usd: 0 } });
    // What the walk did wrong is no fault of the site.
    expect(unit.steps.map((s) => s.status)).toEqual(["pass", "warn"]);
  });
});
