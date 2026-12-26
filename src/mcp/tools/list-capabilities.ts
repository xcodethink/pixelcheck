/**
 * `list_capabilities` — self-describe tool.
 *
 * Returns what the spec-level `tools/list` does not carry: every
 * shipped tool with its kind, what it needs (API keys, a browser,
 * project folders), its result schema title and its static cost band;
 * plus the public env-var table and live state of the result cache.
 *
 * The reply is compact JSON and leaves out what `tools/list` already
 * sends (each tool's description and input schema), so it stays under
 * 10,000 characters; a test holds it to that. It used to repeat them,
 * at about 50,000 characters.
 *
 * Pure introspection. No LLM. No browser. No runtime probe of
 * secrets — secret env vars are NAMED but never valued. Cache file
 * path is exposed (paths are not secrets) so AI agents can write
 * diagnostic / cleanup scripts.
 *
 * Plumbing-wise the tool is a registry projection — every field on
 * the output rows is already on `ToolDefinition`. The only
 * derived data are:
 *   - cache.{enabled, ttl_ms_default, path} — pulled from the
 *     result-cache module so the report reflects whatever the
 *     calling process is actually configured for, not a stale
 *     snapshot.
 *   - env table — hand-curated to mirror the env knobs documented in
 *     `.env.development` / README. Adding a new env var means adding
 *     one row here so `list_capabilities` stays a single source of
 *     truth for AI agents.
 *
 * Naming: top-level fields use snake_case to match the rest of the
 * MCP envelope conventions (`schema_version`, `cost_usd`, etc.). The
 * registry stores camelCase TypeScript names internally; this
 * handler does the snake_case translation.
 */

import { ListCapabilitiesResultSchema } from "../../core/result-schema.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import {
  defaultDbPath as defaultResultCacheDbPath,
} from "../../core/result-cache.js";
import { RESULT_SCHEMA_VERSION } from "../../core/result-schema.js";
import { getPackageVersion } from "../../core/version.js";
import type { ToolDefinition } from "../registry.js";

// Server identity — kept in sync with src/mcp/server.ts. The version is
// read at runtime from package.json (via getPackageVersion) so a release
// bump never has to chase 4+ hardcoded copies through the codebase. The
// name stays inline because there is exactly one of those.
const SERVER_NAME = "pixelcheck";

const DEFAULT_RESULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // mirror result-cache.ts default

const inputSchema = {
  type: "object",
  properties: {},
};

/**
 * Public env-var documentation table. Rows are read-only metadata
 * — NEVER list values, only names + scope + default.
 *
 * Anthropic / OpenAI etc. live under `auth`. A row with `default: ""`
 * means there is no built-in fallback (e.g. ANTHROPIC_API_KEY must be
 * set for any LLM-using tool). Cost-guard knobs land under
 * `cost_guard` so AI agents can filter to one subsystem.
 *
 * IMPORTANT: callers may NOT use `required: true` to determine
 * whether an env var is currently set in the running process. That
 * field is a STATIC dependency declaration. Probing presence at
 * runtime would leak secret-presence — out of scope by design.
 */
function envTable(): Array<{
  name: string;
  description: string;
  scope:
    | "auth"
    | "cache"
    | "cost_guard"
    | "artifacts"
    | "logging"
    | "memory"
    | "reports"
    | "network"
    | "browser";
  default: string;
  required: boolean;
}> {
  return [
    // ── auth ─────────────────────────────────────────────────────
    {
      name: "ANTHROPIC_API_KEY",
      description:
        "Anthropic API key, for the tools that call a model: audit_url, explore_url, judge, compare, extract, diagnose, calibrate_critic, see with a goal, and the act and note steps of act. Without it, see without a goal, act with fixed steps, doctor and the list and report tools still work.",
      scope: "auth",
      default: "",
      required: false,
    },
    // ── network / browser / home ─────────────────────────────────
    {
      name: "PIXELCHECK_ALLOW_PRIVATE",
      description:
        "Set to 1 to let the tools open private network addresses. Link-local addresses (169.254.0.0/16) stay blocked unless PIXELCHECK_ALLOW_HOSTS names them. It does not cover this machine: localhost, 127.0.0.1 and [::1] open without it; 0.0.0.0 stays closed.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_ALLOW_HOSTS",
      description:
        "Private hosts the tools may open and pages may reach: a comma-separated list of host or host:port, such as `staging.internal, 10.0.0.5:8080`. An entry for this machine needs its port (`localhost:8080`, `app.localhost:3000`); one for a link-local address must name the address itself. A name is allowed at any private address it resolves to, now or later, so name only hosts you control. Cloud metadata endpoints stay blocked.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_UPSTREAM_RESOLVES",
      description:
        "Set to 1 when the http:// proxy in HTTPS_PROXY or HTTP_PROXY must look names up itself, such as a corporate one for names this machine cannot resolve. Without it, that proxy gets only the addresses the network guard checked. With it, the proxy must refuse private and local addresses itself.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_BLOCK_LOOPBACK",
      description:
        "Set to 1 to refuse every address of this machine, localhost included, whatever else is set.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_SCENARIO_DIRS",
      description:
        "Folders outside the project that `scenarios_dir` and `personas_dir` may name, separated as in PATH.",
      scope: "artifacts",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_SKIP_BROWSER_DOWNLOAD",
      description:
        "Set to 1 to install the package without its browser (PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 works too); `pixelcheck install` gets it later.",
      scope: "browser",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_STEALTH",
      description:
        "1: audits hide that the browser is automated (webdriver, plugins, WebGL, canvas and audio noise). Default off.",
      scope: "browser",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_HOME",
      description:
        "Folder for PixelCheck's own files: caches, the cost ledger, per-call screenshots and notices.",
      scope: "artifacts",
      default: "~/.pixelcheck",
      required: false,
    },
    {
      name: "PIXELCHECK_DIAGNOSTICS",
      description:
        "Set to full to get all page diagnostics in `see` and `act` replies, not a one-line summary and a file. A call's `diagnostics` argument wins.",
      scope: "artifacts",
      default: "summary",
      required: false,
    },
    {
      name: "PIXELCHECK_INLINE_IMAGE",
      description: "1: see and act put the screenshot in the reply. A call's `inline_image` wins.",
      scope: "artifacts",
      default: "",
      required: false,
    },
    // ── cache ─────────────────────────────────────────────
    {
      name: "AUDIT_RESULT_CACHE_PATH",
      description:
        "SQLite file backing the result cache.",
      scope: "cache",
      default: "~/.pixelcheck/result-cache.db",
      required: false,
    },
    {
      name: "AUDIT_RESULT_CACHE_TTL_MS",
      description:
        "How long a cached result is used; a call's `cache_ttl_ms` wins.",
      scope: "cache",
      default: String(DEFAULT_RESULT_CACHE_TTL_MS),
      required: false,
    },
    {
      name: "AUDIT_RESULT_CACHE_DISABLED",
      description:
        "Set to 1/true/yes to turn the result cache off.",
      scope: "cache",
      default: "",
      required: false,
    },
    // ── cost guard ────────────────────────────────────────
    {
      name: "AUDIT_COST_LEDGER_PATH",
      description:
        "JSON ledger backing the per-day USD cap.",
      scope: "cost_guard",
      default: "~/.pixelcheck/cost-ledger.json",
      required: false,
    },
    {
      name: "AUDIT_COST_MAX_RUN_USD",
      description: "Per-run USD cap enforced inside withCostRun(). Default $5.",
      scope: "cost_guard",
      default: "5",
      required: false,
    },
    {
      name: "AUDIT_COST_MAX_DAILY_USD",
      description: "Per-day (UTC) USD cap enforced via the ledger. Default $50.",
      scope: "cost_guard",
      default: "50",
      required: false,
    },
    {
      name: "AUDIT_COST_GUARD_DISABLED",
      description: "Set to 1/true/yes to turn the cost guard off.",
      scope: "cost_guard",
      default: "",
      required: false,
    },
    // ── artifacts (per-primitive) ────────────────────────────────
    {
      name: "AUDIT_SEES_DIR",
      description: "Artifacts of `see`, a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/sees",
      required: false,
    },
    {
      name: "AUDIT_ACTS_DIR",
      description: "Artifacts of `act`, a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/acts",
      required: false,
    },
    {
      name: "AUDIT_EXTRACTS_DIR",
      description:
        "Artifacts of `extract` (data.json too), a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/extracts",
      required: false,
    },
    {
      name: "AUDIT_JUDGES_DIR",
      description: "Artifacts of `judge`, a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/judges",
      required: false,
    },
    {
      name: "AUDIT_COMPARES_DIR",
      description: "Artifacts of `compare`, a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/compares",
      required: false,
    },
    {
      name: "AUDIT_DIAGNOSE_DIR",
      description: "Artifacts of `diagnose`, a folder per call. Use a folder of its own; prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/diagnoses",
      required: false,
    },
    {
      name: "AUDIT_WHITEBOX_RAW_VALUES",
      description:
        "Debugging only. Set to 1 to include cookie and storage values in page diagnostics; by default they are [REDACTED] and [REDACTED:<length>]. Values under names such as session, token or password stay redacted either way.",
      scope: "artifacts",
      default: "",
      required: false,
    },
    // ── memory / plan cache ──────────────────────────────────────
    {
      name: "AUDIT_MEMORY_PATH",
      description: "SQLite file backing the agent memory store.",
      scope: "memory",
      default: "~/.pixelcheck/memory.db",
      required: false,
    },
    {
      name: "AUDIT_MEMORY_DISABLED",
      description: "Set to 1/true/yes to turn agent memory off.",
      scope: "memory",
      default: "",
      required: false,
    },
    {
      name: "AUDIT_PLAN_CACHE_PATH",
      description: "SQLite file backing the planner's cache.",
      scope: "memory",
      default: "~/.pixelcheck/plan-cache.db",
      required: false,
    },
    {
      name: "AUDIT_PLAN_CACHE_DISABLED",
      description: "Set to 1/true/yes to turn the planner's cache off.",
      scope: "memory",
      default: "",
      required: false,
    },
    // ── logging ───────────────────────────────────────────
    {
      name: "LOG_LEVEL",
      description: "pino log level: trace | debug | info | warn | error | fatal. Default info.",
      scope: "logging",
      default: "info",
      required: false,
    },
    {
      name: "LOG_PRETTY",
      description: "Force pretty-printed logs (1) vs JSON (0). Default: TTY-aware.",
      scope: "logging",
      default: "",
      required: false,
    },
    {
      name: "LOG_FILE",
      description: "Append all log lines to this file as well as stderr.",
      scope: "logging",
      default: "",
      required: false,
    },
  ];
}

function isCacheDisabledByEnv(): boolean {
  const v = (process.env.AUDIT_RESULT_CACHE_DISABLED ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function readEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Snapshot the cache config visible to the calling process. We
 * intentionally read process.env directly (rather than calling a
 * cache helper) so we don't pay the cost of opening the SQLite file
 * just to describe it. `path` reflects whatever the resolution order
 * (env override → home dir default) settled on.
 */
function snapshotCacheInfo(): {
  enabled: boolean;
  ttl_ms_default: number;
  path: string;
} {
  return {
    enabled: !isCacheDisabledByEnv(),
    ttl_ms_default: readEnvNumber(
      "AUDIT_RESULT_CACHE_TTL_MS",
      DEFAULT_RESULT_CACHE_TTL_MS,
    ),
    path: defaultResultCacheDbPath(),
  };
}

/**
 * Project a `ToolDefinition` (camelCase TS) to a `ToolCapability`
 * (snake_case JSON): name, kind, what it needs, its result schema and
 * its cost band. Description and input schema are left out because
 * `tools/list` already sends them; cacheability, side effects and the
 * cost notes are left out to keep the reply short. `result_schema` is
 * omitted when the source `resultSchema` is unset: present means "you
 * can fetch a published JSON Schema by this title", absent means
 * "freeform / undocumented body".
 */
function describeTool(def: ToolDefinition<ToolContent>): Record<string, unknown> {
  const cap: Record<string, unknown> = {
    name: def.name,
    kind: def.kind,
    cost_estimate_usd: {
      typical: def.costEstimateUsd.typical,
      min: def.costEstimateUsd.min,
      max: def.costEstimateUsd.max,
      unit: def.costEstimateUsd.unit,
    },
    requires: {
      api_keys: [...def.requires.apiKeys],
      browser: def.requires.browser,
      ...(def.requires.personasDir !== undefined
        ? { personas_dir: def.requires.personasDir }
        : {}),
      ...(def.requires.scenariosDir !== undefined
        ? { scenarios_dir: def.requires.scenariosDir }
        : {}),
    },
  };
  if (def.resultSchema) cap.result_schema = def.resultSchema;
  return cap;
}

export function buildCapabilities(
  tools: readonly ToolDefinition<ToolContent>[],
): Record<string, unknown> {
  return {
    server: { name: SERVER_NAME, version: getPackageVersion() },
    result_schema_version: RESULT_SCHEMA_VERSION,
    tools: tools.map(describeTool),
    env: envTable(),
    cache: snapshotCacheInfo(),
  };
}

async function handler(_args: Record<string, unknown>): Promise<ToolResult> {
  // Lazy import to avoid the circular dep of pulling server.ts back into
  // a tool registered by server.ts. The registry itself does not own
  // ALL_TOOLS — it's owned by server.ts, the canonical catalog.
  const { ALL_TOOLS } = await import("../server.js");
  const capabilities = buildCapabilities(ALL_TOOLS);
  return stampedTextResult(
    "ListCapabilitiesResult",
    ListCapabilitiesResultSchema,
    capabilities,
  );
}

export const listCapabilitiesTool: ToolDefinition = {
  name: "list_capabilities",
  description:
    "Lists every tool with its kind, what it needs (API keys, a browser, project folders), its result schema and its cost band per call; the environment variables PixelCheck reads (restart the MCP server after changing one); and the result cache state. Compact JSON without each tool's description and arguments, which the tool list already has. No LLM, no browser, no secret values.",
  kind: "meta",
  resultSchema: "ListCapabilitiesResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["fs_reads"],
  requires: { apiKeys: [], browser: false },
  inputSchema,
  handler,
};
