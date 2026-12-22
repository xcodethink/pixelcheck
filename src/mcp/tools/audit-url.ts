/**
 * `audit_url` — full UX audit pipeline against a single URL/persona.
 *
 * Composed `preset` tool: under the hood it builds an ad-hoc autonomous
 * scenario, runs the agent loop, scores it, and writes both JSON and
 * SPA reports. When the N-1~N-4 primitives land, this stays as the
 * curated end-to-end path; primitive callers can choose to skip it.
 */

import * as path from "node:path";
import { loadPersonas, resolvePersonasDir } from "../../core/persona.js";
import { ProjectConfigSchema, ScenarioSchema } from "../../core/types.js";
import { AuditUrlResultSchema } from "../../core/result-schema.js";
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
    url: { type: "string", description: "The URL to audit" },
    persona: {
      type: "string",
      description:
        "Persona id from list_personas, e.g. 'us-english-free-mobile' or 'jp-japanese-pro-desktop'. " +
          "If omitted or not found, a default persona is used; for an id that was not found, the reply says which.",
    },
    scenario: {
      type: "string",
      description:
        "Path to a scenario YAML. Omit to use the default 'smoke' autonomous scenario.",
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
  },
  required: ["url"],
};

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const url = requireString(args.url, "url");
  // SSRF guard: an MCP client is untrusted. Block private/internal/metadata
  // targets unless the operator explicitly opts in.
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);
  const personaId = typeof args.persona === "string" ? args.persona : undefined;
  const costMode = (args.cost_mode as "max" | "balanced" | "economy") ?? "balanced";
  const budget = typeof args.budget_usd === "number" ? args.budget_usd : 2.0;
  const personasDir =
    typeof args.personas_dir === "string" ? args.personas_dir : "./personas";

  // Dynamic imports keep these heavy modules (playwright wrapper, anthropic SDK)
  // out of the MCP server cold-start path. list_personas / list_scenarios never
  // pay this cost.
  const { runAudit } = await import("../../core/runner.js");
  const { writeSpaReport } = await import("../../core/reporter-spa.js");
  const { writeJsonReport } = await import("../../core/reporter.js");

  const personas = await loadPersonas(resolvePersonasDir(personasDir));
  const { persona, notice: personaNotice } = resolvePersonaWithNotice(personas, personaId);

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
      ? [...warnings, "Not scored: no score came back for this page, so overall_score is omitted."]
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
    "Run a UX audit against a URL using one persona. Returns the audit summary + report path.",
  kind: "preset",
  resultSchema: "AuditUrlResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.3,
    min: 0.05,
    max: 2.0,
    unit: "per_persona_scenario",
    notes:
      "Full audit pipeline: navigation + scenario steps + critic vision pass + reporter. Cost scales with scenario step count. `budget_usd` (default $2) stops new units and steps once it is spent, so the one under way can take the run past it. The hard limit for one call is AUDIT_COST_MAX_RUN_USD in the server's environment (default $5); a `budget_usd` above it does not raise it.",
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
    apiKeys: ["ANTHROPIC_API_KEY"],
    browser: true,
    personasDir: true,
  },
  inputSchema,
  handler,
};
