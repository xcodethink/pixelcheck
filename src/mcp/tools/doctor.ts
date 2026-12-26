/**
 * `doctor` — diagnose (and optionally self-heal) the pixelcheck environment.
 *
 * Lets an MCP client (Claude Code, Cursor, Cline, ...) check Node / API key /
 * browser-binary readiness BEFORE calling a browser tool — and, with
 * `{ fix: true }`, download a missing Chrome Headless Shell directly. This
 * closes the loop where an agent registers the MCP server, calls `see`/`judge`,
 * and hits a raw "Executable doesn't exist" crash with no recourse from inside
 * the agent. Now the agent can call `doctor { fix: true }` and continue.
 *
 * The report has two parts: what the page tools and reviews need (Node, the
 * browser, a real launch that opens a page) and what audits and model calls
 * also need (the API key, checked against the Models API, which costs
 * nothing). The reply is an error only when the page tools are not ready.
 * It does not start a second MCP server; the CLI's `pixelcheck doctor` does
 * that check.
 */

import { runDoctor, renderDoctorReport } from "../../commands/doctor.js";
import { auditsReady, exitCodeFor } from "../../commands/doctor-sections.js";
import { textResult, type ToolResult } from "../result.js";
import { settingProblems, withNotice } from "../startup.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    fix: {
      type: "boolean",
      description:
        "Attempt to self-heal a missing browser binary by downloading it directly (bypasses Playwright's extractor).",
    },
    skip_network: {
      type: "boolean",
      description:
        "Skip the network check: whether the Anthropic API accepts the key, or is reachable (offline / air-gapped).",
    },
  },
};

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const fix = args.fix === true;
  const skipNetwork = args.skip_network === true;
  const progress: string[] = [];
  const report = await runDoctor({
    fix,
    skipNetwork,
    launchBrowser: true,
    verifyKey: true,
    onFixProgress: (line) => progress.push(line),
  });
  const pageToolsCode = exitCodeFor(report.checks, "mcp");
  const pageToolsReady = pageToolsCode === 0;
  const body = [
    ...(progress.length > 0 ? [...progress, ""] : []),
    ...renderDoctorReport(report),
    "",
    `Page tools, and reviews and audits you do, ready: ${pageToolsReady ? "yes" : "no"}. Model calls ready: ${auditsReady(report.checks) ? "yes" : "no"}.`,
    `exitCode: ${report.exitCode} for everything (\`pixelcheck doctor\`), ${pageToolsCode} for the page tools ` +
      "alone (`pixelcheck doctor --for mcp`); 0 = ready, 1 = a blocking failure",
  ].join("\n");
  const result = withNotice(textResult(body), settingProblems().join("\n"));
  return pageToolsReady ? result : { ...result, isError: true };
}

export const doctorTool: ToolDefinition = {
  name: "doctor",
  description:
    "Check what PixelCheck needs, in two parts: the page tools, reviews and audits (Node, the browser, a real launch; no API key needed) " +
    "and calls to a model (ANTHROPIC_API_KEY, checked with the Anthropic API at no cost; project config). " +
    "The reply is an error only when the page tools are not ready. Pass { fix: true } to download a missing browser. " +
    "Call it when a browser tool fails to launch; it is not needed before other calls.",
  kind: "meta",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  // Reads the browser cache + config and launches the browser to open a
  // test page (`navigation`, so the tool is open-world). The key check and
  // (with fix) the browser download are network too, but `network_egress`
  // in this taxonomy means "needs an LLM key to work" (it must agree with a
  // non-empty apiKeys requirement), and doctor works without one.
  sideEffects: ["fs_reads", "navigation"],
  // With { fix: true } it downloads the browser into Playwright's shared
  // browser cache, outside PixelCheck's own folder, so it is not read-only.
  // It only adds what is missing, or replaces a browser whose executable
  // cannot be run at all, with the same build (not destructive: nothing
  // usable is removed), and a second call finds the browser installed
  // (idempotent).
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  requires: { apiKeys: [], browser: true },
  inputSchema,
  handler,
};
