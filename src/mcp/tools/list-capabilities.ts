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
 * means there is no built-in fallback (e.g. ANTHROPIC_API_KEY). Cost-guard knobs land under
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
        "Anthropic API key. Needed by audit_url, explore_url, calibrate_critic, and the act and note steps of act. With it, a model instead of the calling AI does judge, compare, diagnose, extract, and see with a goal.",
      scope: "auth",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_JUDGE_BY",
      description:
        "Who judges: caller (the AI that calls the tool, at no cost) or model. Default: a model when the key is set. A call's `judge_by` wins.",
      scope: "auth",
      default: "",
      required: false,
    },
    // ── network / browser / home ─────────────────────────────────
    {
      name: "PIXELCHECK_ALLOW_PRIVATE",
      description:
        "1: the tools may open private network addresses, which are blocked otherwise. Link-local ones (169.254.0.0/16) stay blocked unless PIXELCHECK_ALLOW_HOSTS names them. localhost, 127.0.0.1 and [::1] open without it; other spellings such as 0.0.0.0 stay closed.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_ALLOW_HOSTS",
      description:
        "Hosts the tools may open, and pages may reach, even when private: a comma-separated list of host or host:port, such as `staging.internal, 10.0.0.5:8080`. An entry for this machine needs its port (`localhost:8080`, `app.localhost:3000`). A link-local address opens only when an entry names the address itself. An entry for a name allows it at any private address the name resolves to, now or later, so name only hosts you control. Cloud metadata endpoints stay blocked.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_UPSTREAM_RESOLVES",
      description:
        "1: the http:// proxy in HTTPS_PROXY or HTTP_PROXY looks names up itself, as a corporate proxy may have to. It then gets the name, not only the addresses the network guard checked, and must refuse private and local addresses itself.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_BLOCK_LOOPBACK",
      description:
        "1: refuse localhost, 127.0.0.1, [::1] and every other address of this machine, whatever else is set.",
      scope: "network",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_SKIP_BROWSER_DOWNLOAD",
      description:
        "1: do not download the browser when the package is installed (PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 works too). Install it later with `pixelcheck install`.",
      scope: "browser",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_STEALTH",
      description:
        "1: audits hide that the browser is automated (webdriver, plugins, WebGL, canvas and audio noise).",
      scope: "browser",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_MAX_SESSIONS",
      description: "Most sessions open at once.",
      scope: "browser",
      default: "3",
      required: false,
    },
    {
      name: "PIXELCHECK_SESSION_IDLE_MINUTES",
      description: "Minutes an unused session stays open.",
      scope: "browser",
      default: "30",
      required: false,
    },
    {
      name: "PIXELCHECK_UPLOAD_DIR",
      description: "Folder whose files act may upload.",
      scope: "browser",
      default: "",
      required: false,
    },
    {
      name: "PIXELCHECK_HOME",
      description:
        "PixelCheck's own files: caches, the cost ledger, screenshots and notices.",
      scope: "artifacts",
      default: "~/.pixelcheck",
      required: false,
    },
    {
      name: "PIXELCHECK_DIAGNOSTICS",
      description:
        "full: all page diagnostics in `see` and `act` replies, not a one-line summary and a file. A call's `diagnostics` wins.",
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
        "1/true/yes turns the result cache off.",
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
      description: "USD cap per run.",
      scope: "cost_guard",
      default: "5",
      required: false,
    },
    {
      name: "AUDIT_COST_MAX_DAILY_USD",
      description: "USD cap per day (UTC).",
      scope: "cost_guard",
      default: "50",
      required: false,
    },
    {
      name: "AUDIT_COST_GUARD_DISABLED",
      description: "1/true/yes turns the cost guard off.",
      scope: "cost_guard",
      default: "",
      required: false,
    },
    // ── artifacts (per-primitive) ────────────────────────────────
    {
      name: "AUDIT_SEES_DIR",
      description: "Artifacts of `see`, a folder per call. Give it its own folder: prune deletes old ones.",
      scope: "artifacts",
      default: "~/.pixelcheck/sees",
      required: false,
    },
    {
      name: "AUDIT_ACTS_DIR",
      description: "Artifacts of `act`; see AUDIT_SEES_DIR.",
      scope: "artifacts",
      default: "~/.pixelcheck/acts",
      required: false,
    },
    {
      name: "AUDIT_EXTRACTS_DIR",
      description: "Artifacts of `extract` (data.json too); see AUDIT_SEES_DIR.",
      scope: "artifacts",
      default: "~/.pixelcheck/extracts",
      required: false,
    },
    {
      name: "AUDIT_JUDGES_DIR",
      description: "Artifacts of `judge`; see AUDIT_SEES_DIR.",
      scope: "artifacts",
      default: "~/.pixelcheck/judges",
      required: false,
    },
    {
      name: "AUDIT_COMPARES_DIR",
      description: "Artifacts of `compare`; see AUDIT_SEES_DIR.",
      scope: "artifacts",
      default: "~/.pixelcheck/compares",
      required: false,
    },
    {
      name: "AUDIT_DIAGNOSE_DIR",
      description: "Artifacts of `diagnose`; see AUDIT_SEES_DIR.",
      scope: "artifacts",
      default: "~/.pixelcheck/diagnoses",
      required: false,
    },
    {
      name: "AUDIT_WHITEBOX_RAW_VALUES",
      description:
        "Debugging only. 1: page diagnostics include cookie and storage values; those under names such as session, token or password stay [REDACTED].",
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
      description: "1/true/yes turns agent memory off.",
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
      description: "1/true/yes turns the planner's cache off.",
      scope: "memory",
      default: "",
      required: false,
    },
    // ── logging ───────────────────────────────────────────
    {
      name: "LOG_LEVEL",
      description: "trace | debug | info | warn | error | fatal.",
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
      ...(def.requires.optionalApiKeys ? { optional_api_keys: [...def.requires.optionalApiKeys] } : {}),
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
