/**
 * `audit_url` — full UX audit pipeline against a single URL/persona.
 *
 * Composed `preset` tool: under the hood it builds an ad-hoc autonomous
 * scenario, runs the agent loop, scores it, and writes both JSON and
 * SPA reports. When the N-1~N-4 primitives land, this stays as the
 * curated end-to-end path; primitive callers can choose to skip it.
 *
 * That needs an API key. Without one (`judge_by`) the reply is an
 * `AuditBrief`, and the AI that called walks the site and sends its verdict
 * in a second call (caller-audit.ts).
 */

import * as path from "node:path";
import { loadPersonas, resolvePersonasDir } from "../../core/persona.js";
import { ProjectConfigSchema, ScenarioSchema } from "../../core/types.js";
import { AuditUrlResultSchema } from "../../core/result-schema.js";
import { whoJudges } from "../../core/judgement/request.js";
import { assertFolderAllowed } from "../allowed-folder.js";
import { AUDIT_ARGS, auditFollowUp, isAuditFollowUp, startAudit, type CallerReport } from "../caller-audit.js";
import { WAIT_ARG } from "../job-calls.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import { presetFailureFields } from "../preset-failure.js";
import { requireString, resolvePersonaWithNotice } from "../helpers.js";
import { withNotice } from "../startup.js";
import type { ToolDefinition } from "../registry.js";
import { throwIfCallCancelled } from "../../core/call-scope.js";
import { isUnitScored } from "../../core/unit-score.js";
import { saveMcpAuditToHistory } from "../history-save.js";

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The URL to audit. Not needed with audit_id." },
    persona: {
      type: "string",
      description:
        "Persona id from list_personas, e.g. 'us-english-free-mobile' or 'jp-japanese-pro-desktop'. " +
          "If omitted or not found, a default persona is used; for an id that was not found, the reply says which.",
    },
    budget_usd: {
      type: "number",
      description:
        "USD this audit should spend at most. Once it is spent no new unit or step starts, so the one under way can go past it; AUDIT_COST_MAX_RUN_USD in the server's environment is the hard limit per call. Defaults to 2.0.",
    },
    cost_mode: {
      type: "string",
      enum: ["max", "balanced", "economy"],
      description: "Cost/quality profile. Defaults to 'balanced'.",
    },
    personas_dir: {
      type: "string",
      description:
        "Optional folder of persona YAML files. Defaults to ./personas when that folder exists, otherwise the bundled personas.",
    },
    ...AUDIT_ARGS,
    ...WAIT_ARG,
  },
};

const NOT_SCORED = "Not scored: no score came back for this page, so overall_score is omitted.";

/** The reply with the report of an audit the calling AI did. */
function callerReply({ audit, report_json, report_html, warnings }: CallerReport): ToolResult {
  const r = audit.results[0]!;
  const scored = isUnitScored(r);
  const all = scored ? warnings : [...warnings, "Not scored: every dimension was cannot_tell, so overall_score is omitted."];
  return stampedTextResult("AuditUrlResult", AuditUrlResultSchema, {
    status: r.status,
    ...(scored ? { overall_score: r.overall_score } : {}),
    judged_by: "caller",
    ...(r.not_scored ? { not_scored: r.not_scored } : {}),
    cost_usd: 0,
    issues: r.issues.length,
    critical_issues: audit.summary.critical_issues,
    report_json,
    report_html,
    ...(all.length > 0 ? { warnings: all } : {}),
  });
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  if (isAuditFollowUp("audit_url", args)) return auditFollowUp("audit_url", args, callerReply);
  const url = requireString(args.url, "url");
  if (typeof args.personas_dir === "string") assertFolderAllowed(args.personas_dir);
  // SSRF guard: an MCP client is untrusted. Block private/internal/metadata
  // targets unless the operator explicitly opts in.
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);
  const personaId = typeof args.persona === "string" ? args.persona : undefined;
  const costMode = (args.cost_mode as "max" | "balanced" | "economy") ?? "balanced";
  const budget = typeof args.budget_usd === "number" ? args.budget_usd : 2.0;
  const personasDir =
    typeof args.personas_dir === "string" ? args.personas_dir : "./personas";

  const personas = await loadPersonas(resolvePersonasDir(personasDir));
  const { persona, notice: personaNotice } = resolvePersonaWithNotice(personas, personaId);
  if (whoJudges(args.judge_by) === "caller") {
    return withNotice(startAudit({ tool: "audit_url", url, persona }), personaNotice ?? null);
  }

  // Dynamic imports keep these heavy modules (playwright wrapper, anthropic SDK)
  // out of the MCP server cold-start path. list_personas / list_scenarios never
  // pay this cost.
  const { runAudit } = await import("../../core/runner.js");
  const { writeSpaReport } = await import("../../core/reporter-spa.js");
  const { writeJsonReport } = await import("../../core/reporter.js");

  // Build an ad-hoc autonomous scenario (schema fills defaults)
  const scenario = ScenarioSchema.parse({
    id: "mcp-audit",
    name: `MCP audit: ${url}`,
    priority: "P1",
    goal: `Evaluate the UX and functional health of ${url} as ${persona.display_name}`,
    applies_to: { personas: [persona.id] },
    mode: "autonomous",
    start_url: url,
    success_criteria: [
      {
        id: "page_loads",
        description: "Page loads without errors",
        verification: "error",
        expected: { pageerror_max: 0 },
      },
    ],
    agent_config: { max_actions: 15 },
  });

  const config = ProjectConfigSchema.parse({
    project_name: "mcp",
    base_url: url,
    default_concurrency: 1,
    budget_usd: budget,
    cost_mode: costMode,
  });

  const outRoot = path.resolve("./reports/mcp");
  const { audit, executionFailures, warnings } = await runAudit({
    config,
    personas,
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: outRoot,
    headless: true,
    tag: "mcp",
  });

  // A cancelled run stops part-way, and its report would read like a
  // finished one that found little. Write none; the reply is not sent
  // either.
  throwIfCallCancelled();
  const runDir = path.join(outRoot, audit.run_id);
  const jsonPath = writeJsonReport(audit, runDir);
  const spaPath = writeSpaReport(audit, runDir, { warnings });
  const historyWarning = await saveMcpAuditToHistory(audit);
  if (historyWarning) warnings.push(historyWarning);
  const r = audit.results[0];
  // A unit with no score has `overall_score: 0`, which reads as a page that
  // scored 0. Leave the field out and say why instead.
  const scored = r !== undefined && isUnitScored(r);
  const replyWarnings =
    r !== undefined && !scored
      ? [...warnings, NOT_SCORED]
      : warnings;
  return withNotice(
    stampedTextResult("AuditUrlResult", AuditUrlResultSchema, {
      status: r?.status,
      ...(scored ? { overall_score: r.overall_score } : {}),
      cost_usd: audit.summary.total_cost_usd,
      issues: r?.issues.length ?? 0,
      critical_issues: audit.summary.critical_issues,
      report_json: jsonPath,
      report_html: spaPath,
      ...presetFailureFields({ label: "audit", url, audit, executionFailures }),
      ...(replyWarnings.length > 0 ? { warnings: replyWarnings } : {}),
    }),
    personaNotice ?? null,
  );
}

export const auditUrlTool: ToolDefinition = {
  name: "audit_url",
  description:
    "Audit a site as one persona, with a report. No API key: you do it. The reply (status awaiting_walkthrough) says who to be, what to look for and which browser session to use see and act in; then call this again with audit_id and verdict. With ANTHROPIC_API_KEY a model does it in one call.",
  kind: "preset",
  resultSchema: "AuditUrlResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.3,
    min: 0,
    max: 2.0,
    unit: "per_persona_scenario",
    notes:
      "Free when the caller audits. With a key, the full audit pipeline: navigation + scenario steps + critic vision pass + reporter. Cost scales with scenario step count. `budget_usd` (default $2) stops new units and steps once it is spent, so the one under way can take the run past it. The hard limit for one call is AUDIT_COST_MAX_RUN_USD in the server's environment (default $5); a `budget_usd` above it does not raise it.",
  },
  // The audit runs an autonomous agent loop (up to 15 actions) that clicks
  // and types on the page, so it can change state there.
  sideEffects: [
    "navigation",
    "state_changing",
    "network_egress",
    "fs_writes_artifacts",
    "fs_writes_history",
  ],
  requires: {
    apiKeys: [],
    optionalApiKeys: ["ANTHROPIC_API_KEY"],
    browser: true,
    personasDir: true,
  },
  inputSchema,
  handler,
};
