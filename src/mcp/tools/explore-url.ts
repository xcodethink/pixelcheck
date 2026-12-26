/**
 * `explore_url` — autonomous agent run with a free-form goal.
 *
 * Composed `preset` tool. Lighter than `audit_url`: no scenario YAML,
 * just goal + URL → agent loop → convergence summary, plus the same JSON
 * and HTML reports `audit_url` writes. Once N-1 (`see`) and N-2 (`act`)
 * primitives ship, AI clients can either keep using this preset or wire
 * their own loop.
 *
 * Without an API key (`judge_by`) the calling AI explores itself, as with
 * `audit_url` (caller-audit.ts).
 */

import * as path from "node:path";
import { loadPersonas, resolvePersonasDir } from "../../core/persona.js";
import { ProjectConfigSchema, ScenarioSchema } from "../../core/types.js";
import { ExploreUrlResultSchema } from "../../core/result-schema.js";
import { whoJudges } from "../../core/judgement/request.js";
import { AUDIT_ARGS, auditFollowUp, isAuditFollowUp, startAudit, type CallerReport } from "../caller-audit.js";
import { WAIT_ARG } from "../job-calls.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import { presetFailureFields } from "../preset-failure.js";
import { requireString, resolvePersonaWithNotice } from "../helpers.js";
import { withNotice } from "../startup.js";
import type { ToolDefinition } from "../registry.js";
import { throwIfCallCancelled } from "../../core/call-scope.js";
import { saveMcpAuditToHistory } from "../history-save.js";

/**
 * The most actions one exploration may take. Each action is a model call;
 * the default is 30.
 */
export const MAX_EXPLORE_ACTIONS = 100;

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The start URL. Not needed with audit_id, nor is goal." },
    goal: { type: "string", description: "The exploration goal, in natural language" },
    success_criteria: {
      type: "array",
      items: { type: "string" },
      description:
        "One or more human-language success criteria the agent must satisfy.",
    },
    persona: { type: "string", description: "Persona id from list_personas. Optional." },
    budget_usd: {
      type: "number",
      description:
        "USD this run should spend at most. Once it is spent no new unit or step starts, so the one under way can go past it; AUDIT_COST_MAX_RUN_USD in the server's environment is the hard limit per call. Default: 2.0.",
    },
    max_actions: {
      type: "integer",
      minimum: 1,
      maximum: MAX_EXPLORE_ACTIONS,
      description: `Hard cap on agent actions, 1 to ${MAX_EXPLORE_ACTIONS}. Default: 30.`,
    },
    ...AUDIT_ARGS,
    ...WAIT_ARG,
  },
};

/** The reply with the report of an exploration the calling AI did. */
function callerReply({ audit, report_json, report_html, warnings }: CallerReport): ToolResult {
  const r = audit.results[0]!;
  const { convergence_reason, criteria_met, criteria_missed, total_actions } = r.agent_summary!;
  return stampedTextResult("ExploreUrlResult", ExploreUrlResultSchema, {
    status: r.status,
    convergence: convergence_reason,
    criteria_met,
    criteria_missed,
    total_actions,
    judged_by: "caller",
    ...(r.not_scored ? { not_scored: r.not_scored } : {}),
    cost_usd: 0,
    report_json,
    report_html,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  if (isAuditFollowUp("explore_url", args)) return auditFollowUp("explore_url", args, callerReply);
  const url = requireString(args.url, "url");
  // SSRF guard: an MCP client is untrusted. Block private/internal/metadata
  // targets unless the operator explicitly opts in.
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);
  const goal = requireString(args.goal, "goal");
  const criteriaInput = Array.isArray(args.success_criteria)
    ? (args.success_criteria as string[])
    : [];
  const personaId = typeof args.persona === "string" ? args.persona : undefined;
  const budget = typeof args.budget_usd === "number" ? args.budget_usd : 2.0;
  const maxActions =
    typeof args.max_actions === "number" ? args.max_actions : 30;
  if (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > MAX_EXPLORE_ACTIONS) {
    throw new Error(
      `max_actions must be a whole number from 1 to ${MAX_EXPLORE_ACTIONS}; got ${maxActions}.`,
    );
  }

  const personas = await loadPersonas(resolvePersonasDir());
  const { persona, notice: personaNotice } = resolvePersonaWithNotice(personas, personaId);
  if (whoJudges(args.judge_by) === "caller") {
    return withNotice(
      startAudit({ tool: "explore_url", url, persona, goal, success_criteria: criteriaInput, max_actions: args.max_actions === undefined ? undefined : maxActions }),
      personaNotice ?? null,
    );
  }

  const { runAudit } = await import("../../core/runner.js");
  const { writeSpaReport } = await import("../../core/reporter-spa.js");
  const { writeJsonReport } = await import("../../core/reporter.js");

  const successCriteria =
    criteriaInput.length > 0
      ? criteriaInput.map((d, i) => ({
          id: `c${i}`,
          description: d,
          verification: "visual" as const,
        }))
      : [{ id: "goal_met", description: goal, verification: "visual" as const }];

  const scenario = ScenarioSchema.parse({
    id: "mcp-explore",
    name: `MCP explore: ${goal.slice(0, 40)}`,
    priority: "P1",
    goal,
    applies_to: { personas: [persona.id] },
    mode: "autonomous",
    start_url: url,
    success_criteria: successCriteria,
    agent_config: { max_actions: maxActions },
  });

  const config = ProjectConfigSchema.parse({
    project_name: "mcp-explore",
    base_url: url,
    default_concurrency: 1,
    budget_usd: budget,
    cost_mode: "balanced",
  });

  const outRoot = path.resolve("./reports/mcp-explore");
  const { audit, executionFailures, warnings } = await runAudit({
    config,
    personas,
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: outRoot,
    headless: true,
    tag: "explore",
  });

  // Written for every run, so a failed or surprising exploration can be
  // inspected the same way as an audit_url run.
  // A cancelled run stops part-way, and its report would read like a
  // finished one that found little. Write none; the reply is not sent
  // either.
  throwIfCallCancelled();
  const runDir = path.join(outRoot, audit.run_id);
  const jsonPath = writeJsonReport(audit, runDir);
  const spaPath = writeSpaReport(audit, runDir, { warnings });
  // The reply has no warnings field; a failure to save is logged.
  await saveMcpAuditToHistory(audit);
  const r = audit.results[0];
  return withNotice(
    stampedTextResult("ExploreUrlResult", ExploreUrlResultSchema, {
      status: r?.status,
      convergence: r?.agent_summary?.convergence_reason,
      criteria_met: r?.agent_summary?.criteria_met,
      criteria_missed: r?.agent_summary?.criteria_missed,
      total_actions: r?.agent_summary?.total_actions,
      cost_usd: audit.summary.total_cost_usd,
      report_json: jsonPath,
      report_html: spaPath,
      ...presetFailureFields({ label: "exploration", url, audit, executionFailures }),
    }),
    personaNotice ?? null,
  );
}

export const exploreUrlTool: ToolDefinition = {
  name: "explore_url",
  description:
    "Explore a site with a goal in your own words, and report what was met. No API key: you do it, in the same steps as audit_url. With ANTHROPIC_API_KEY a model does it in one call.",
  kind: "preset",
  resultSchema: "ExploreUrlResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.15,
    min: 0,
    max: 2.0,
    unit: "per_call",
    notes:
      "Free when the caller explores. With a key, an autonomous agent loop with free-form goal — cost scales with action count and replan rate. `budget_usd` (default $2) stops new units and steps once it is spent, so the one under way can take the run past it. The hard limit for one call is AUDIT_COST_MAX_RUN_USD in the server's environment (default $5); a `budget_usd` above it does not raise it.",
  },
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
