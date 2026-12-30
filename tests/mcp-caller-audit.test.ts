/**
 * An audit the calling AI does itself, as an MCP client sees it: the brief,
 * the calls that go on with it, and the report its verdict becomes. The steps
 * are put on record as `see` and `act` would; no browser and no model.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordStep } from "../src/core/caller-audit/recorder.js";
import { AUDIT_IDLE_MS, readAudit, saveAudit } from "../src/core/caller-audit/store.js";
import type { AuditBrief } from "../src/core/result-schema.js";
import type { ToolContent } from "../src/mcp/result.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";
import { textOf } from "./helpers/reply-text.js";

const handle = makeCallToolHandler(
  { get: (name) => ALL_TOOLS.find((t) => t.name === name) },
  () => undefined,
  () => null,
  () => null,
);

/** Call a tool; `text` is every text block of the reply, `json` the first. */
async function call(name: string, args: Record<string, unknown>) {
  const extra = { signal: new AbortController().signal, requestId: 1, sendNotification: async () => undefined };
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, extra as never)) as { content: ToolContent[]; isError?: boolean };
  const text = reply.content.filter((b) => b.type === "text").map(textOf);
  return { isError: reply.isError, text: text.join("\n"), json: () => JSON.parse(text[0]!) as Record<string, unknown> };
}

const URL = "https://shop.example/";
let home: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-caller-audit-")));
  vi.stubEnv("PIXELCHECK_HOME", path.join(home, "home"));
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("PIXELCHECK_JUDGE_BY", "");
  vi.spyOn(process, "cwd").mockReturnValue(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function begin(name = "audit_url", more: Record<string, unknown> = {}): Promise<AuditBrief> {
  const reply = await call(name, { url: URL, ...(name === "explore_url" ? { goal: "Find the price" } : {}), ...more });
  expect(reply.isError, reply.text).toBeUndefined();
  return reply.json() as unknown as AuditBrief;
}

/** Put `count` steps on record, as calls of `see` in the audit's session do. */
async function walk(id: string, count = 2): Promise<void> {
  for (let i = 0; i < count; i++) {
    const file = path.join(home, `shot-${i}.png`);
    fs.writeFileSync(file, `picture ${i}`);
    const seen = { status: "ok", url_final: URL, title: "Shop", duration_ms: 100, console: { errors: [] }, screenshot: { path: file, sha256: "a".repeat(64) } };
    await recordStep(readAudit(id), { tool: "see", url: URL }, seen as never);
  }
}

const scores = (id: string, score = 7) => readAudit(id).dimensions.map((dimension) => ({ dimension, score, reason: "Seen." }));
const reportsIn = (folder: string): string[] => (fs.existsSync(path.join(home, "reports", folder)) ? fs.readdirSync(path.join(home, "reports", folder)).filter((n) => !n.startsWith(".")) : []);

describe("going on with an audit", () => {
  it("gives the brief again with the steps so far, for the audit_id alone", async () => {
    const { audit_id } = await begin();
    await walk(audit_id, 1);
    const again = await call("audit_url", { audit_id });
    expect(again.json()).toMatchObject({ audit_id, status: "awaiting_walkthrough" });
    expect((again.json() as unknown as AuditBrief).steps).toHaveLength(1);
    expect(reportsIn("mcp")).toEqual([]);
  });

  it("needs the audit_id with a verdict, and the tool the audit came from", async () => {
    const lone = await call("explore_url", { verdict: { scores: [] } });
    expect(lone.isError).toBe(true);
    expect(lone.text).toContain("`verdict` needs the `audit_id`");
    expect(lone.text).toContain("Call explore_url with a url");
    const { audit_id } = await begin();
    const other = await call("explore_url", { audit_id });
    expect(other.isError).toBe(true);
    expect(other.text).toContain(`Audit ${audit_id} came from audit_url: call audit_url with it, not explore_url.`);
  });

  it("goes on after a verdict that could not be used", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    const refused = await call("audit_url", { audit_id, verdict: { scores: [], issues: [] } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("no report was written");
    expect(reportsIn("mcp")).toEqual([]);
    expect((await call("audit_url", { audit_id, verdict: { scores: scores(audit_id), issues: [] } })).isError).toBeUndefined();
  });

  it("is refused once nothing was done for too long", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    const audit = readAudit(audit_id);
    vi.useFakeTimers({ now: Date.now() + AUDIT_IDLE_MS + 1, toFake: ["Date"] });
    try {
      const late = await call("audit_url", { audit_id, verdict: { scores: scores(audit_id), issues: [] } });
      expect(late.isError).toBe(true);
      expect(late.text).toContain("is over: nothing was done for 120 min");
    } finally {
      vi.useRealTimers();
    }
    expect(readAudit(audit_id).reported).toBe(audit.reported);
  });
});

describe("the reply to a verdict", () => {
  it("has the score and the report, and the same report for whatever comes after it", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    const first = await call("audit_url", { audit_id, verdict: { scores: scores(audit_id, 6), issues: [] } });
    const report = first.json();
    expect(report).toMatchObject({ status: "pass", overall_score: 6, judged_by: "caller", cost_usd: 0, issues: 0 });
    for (const file of [report.report_json, report.report_html]) expect(fs.existsSync(file as string)).toBe(true);
    expect(report).not.toHaveProperty("warnings");

    const second = await call("audit_url", { audit_id, verdict: { scores: scores(audit_id, 1), issues: [] } });
    expect(second.json()).toEqual(report);
    expect(second.text).toMatch(/This audit had its verdict at .*This is that report; the verdict in this call was not used\./);
    const asked = await call("audit_url", { audit_id });
    expect(asked.text).toMatch(/This is that report\.$/m);
    expect(reportsIn("mcp")).toHaveLength(1);
  });

  it("is one report for two verdicts at the same time", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    const verdict = (score: number) => call("audit_url", { audit_id, verdict: { scores: scores(audit_id, score), issues: [] } });
    const [one, other] = await Promise.all([verdict(8), verdict(3)]);
    expect(one.json()).toMatchObject({ overall_score: 8 });
    expect(other.json()).toEqual(one.json());
    expect(other.text).toContain("the verdict in this call was not used");
    expect(reportsIn("mcp")).toHaveLength(1);
  });

  it("has no score when nothing could be told, and says so instead of 0", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    const unknown = scores(audit_id).map(({ dimension }) => ({ dimension, cannot_tell: true, reason: "Behind a login." }));
    const reply = (await call("audit_url", { audit_id, verdict: { scores: unknown, issues: [] } })).json();
    expect(reply).not.toHaveProperty("overall_score");
    expect(reply.not_scored).toHaveLength(unknown.length);
    expect(reply.warnings).toEqual(["Not scored: every dimension was cannot_tell, so overall_score is omitted."]);
  });

  it("is still the report when the history cannot be written, and says what that means", async () => {
    const { audit_id } = await begin();
    await walk(audit_id);
    fs.mkdirSync(path.join(home, "reports", "history.db"), { recursive: true });
    const reply = (await call("audit_url", { audit_id, verdict: { scores: scores(audit_id), issues: [] } })).json();
    expect(fs.existsSync(reply.report_json as string)).toBe(true);
    expect(reply.warnings).toEqual([expect.stringMatching(/^This run was not saved to .*history\.db \(.+\), so get_last_report will not return it\.$/)]);
  });
});

describe("an exploration", () => {
  const verdictOn = (id: string, met: boolean[]) => ({
    scores: scores(id),
    issues: [],
    criteria: met.map((m, i) => ({ id: `c${i}`, met: m, reason: "Looked." })),
  });

  it("answers each success criterion the call gave, and says what is left open", async () => {
    const { audit_id } = await begin("explore_url", { success_criteria: ["The price is shown", "The size can be chosen"], max_actions: 10 });
    await walk(audit_id);
    const reply = (await call("explore_url", { audit_id, verdict: verdictOn(audit_id, [true, false]) })).json();
    expect(reply).toMatchObject({ status: "pass_with_issues", criteria_met: ["c0"], criteria_missed: ["c1"], total_actions: 2, judged_by: "caller", cost_usd: 0, convergence: "no_progress" });
    expect(reportsIn("mcp-explore")).toHaveLength(1);
  });

  it("passes when every criterion is met and nothing was found", async () => {
    const { audit_id } = await begin("explore_url", { success_criteria: ["The price is shown", "The size can be chosen"] });
    await walk(audit_id);
    const reply = (await call("explore_url", { audit_id, verdict: verdictOn(audit_id, [true, true]) })).json();
    expect(reply).toMatchObject({ status: "pass", criteria_missed: [], convergence: "goal_met" });
  });

  it("ends for want of actions when it used every one it had, and takes the picture of an issue along", async () => {
    const { audit_id } = await begin("explore_url", { success_criteria: ["The price is shown"], max_actions: 2 });
    await walk(audit_id);
    const issue = { step: "s2", severity: "high", description: "No price", recommendation: "Show it" };
    const reply = (await call("explore_url", { audit_id, verdict: { ...verdictOn(audit_id, [false]), issues: [issue] } })).json();
    expect(reply.convergence).toBe("max_actions");
    const run = JSON.parse(fs.readFileSync(reply.report_json as string, "utf8")) as { results: Array<{ issues: Array<{ screenshot?: string }> }> };
    expect(run.results[0]!.issues[0]!.screenshot).toMatch(/s2\.png$/);
  });

  it("is met when every criterion is, and the report names what stood in the way of a step", async () => {
    const { audit_id } = await begin("explore_url", { success_criteria: ["The price is shown"] });
    await walk(audit_id);
    const audit = readAudit(audit_id);
    saveAudit({ ...audit, steps: audit.steps.map((s) => ({ ...s, page_problem: "captcha" as const })) });
    const reply = await call("explore_url", { audit_id, verdict: verdictOn(audit_id, [true]) });
    expect(reply.isError, reply.text).toBeUndefined();
    expect(reply.json()).toMatchObject({ convergence: "goal_met" });
    expect(fs.readFileSync(reply.json().report_json as string, "utf8")).toContain("captcha");
  });
});
