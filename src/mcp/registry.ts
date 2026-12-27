/**
 * MCP tool registry.
 *
 * Each tool surfaces itself as a `ToolDefinition` from `src/mcp/tools/*.ts`
 * and is registered here. The server's `ListToolsRequestSchema` handler
 * iterates the registry to derive the public catalog, and the
 * `CallToolRequestSchema` handler routes by name. Adding a new tool means
 * writing one `tools/<name>.ts` file and registering it — no per-tool
 * switch-case in `server.ts`.
 *
 * Why a registry instead of a flat array of handlers:
 *   - Single source of truth: input schema, description, kind, result
 *     schema name, and handler all live in one record per tool.
 *   - self-describe (`list_capabilities`) just iterates the registry.
 *   - Kind discrimination (`preset` vs `primitive`) lets clients show
 *     audit_url etc. as composed presets and the primitives
 *     as building blocks.
 *
 * The registry deliberately does NOT wrap handlers in `withCostRun` or
 * try/catch: those are transport-level concerns owned by `server.ts`,
 * not registry concerns. Keeping the registry side-effect-free makes it
 * trivial to unit-test handler routing without spinning up cost-guard
 * scopes.
 */

import type { ToolAnnotations } from "./annotations.js";
import type { TextContent, ToolContent, ToolResult } from "./result.js";

/**
 * `preset`: a curated combination of primitives shipped as one tool
 *           (e.g. `audit_url` runs the full audit pipeline).
 * `primitive`: a single capability building block (`see`, `act`,
 *           `extract`, `compare`).
 * `meta`: introspection / discovery (list_personas, list_scenarios,
 *         get_last_report, list_capabilities), and what looks after the
 *         server itself (session, doctor).
 */
export type ToolKind = "preset" | "primitive" | "meta";

/**
 * Side effects a handler may produce. Mirrors the Zod
 * `ToolSideEffectSchema` in `src/core/result-schema.ts`. List every
 * effect a tool's own body can cause — cross-tool effects (e.g.
 * `compare` calls `judge` which writes artifacts) are NOT propagated;
 * each row covers what its own handler does.
 */
export type ToolSideEffect =
  | "navigation"
  | "state_changing"
  | "fs_writes_artifacts"
  | "fs_writes_history"
  | "fs_reads"
  | "network_egress";

/** Static cost band for one invocation of a tool. */
export interface ToolCostEstimate {
  typical: number;
  min: number;
  max: number;
  unit: "per_call" | "per_step" | "per_persona_scenario";
  notes?: string;
}

/**
 * Static dependency declarations. INTENTIONALLY does not probe runtime
 * state (whether each env var is currently set) — that would leak
 * secret-presence to every caller. Agents who hit a missing
 * dependency get a normal error from the tool body.
 */
export interface ToolRequirements {
  /** Env var names of the keys this tool does not work without. */
  apiKeys: string[];
  /**
   * Keys the tool uses when they are set and works without: the AI that
   * called it then does the part a model would have done. In `act`, two
   * types of step fail without one.
   */
  optionalApiKeys?: string[];
  /** Whether the handler launches a Chromium instance. */
  browser: boolean;
  /** Whether the project has to have a scenarios/ directory. */
  scenariosDir?: boolean;
}

/**
 * What the server knows about one tool call besides its arguments.
 *
 * Every call that arrives through the MCP server gets one. A handler
 * called directly (by a test or the CLI) may get none, so handlers treat
 * it as optional.
 */
export interface ToolCallContext {
  /**
   * Aborted when the client cancels this call (`notifications/cancelled`),
   * the connection to the client closes, or the call's time limit passes. In
   * a call that has replied and goes on as a job (job-calls.ts), `job_cancel`
   * takes the place of the client's cancel.
   */
  signal: AbortSignal;
  /**
   * Report how far the call has got. Sends `notifications/progress` when
   * the client asked for progress (its request carried a `progressToken`)
   * and does nothing otherwise. `progress` must grow from one report to
   * the next, as MCP requires; a report that does not grow is dropped. A
   * report that cannot be sent is dropped too: progress never fails a call.
   * So is one after the call has replied and goes on as a job; what a job
   * says about itself it reports through core/jobs/progress.ts.
   */
  sendProgress: (progress: number, total?: number, message?: string) => Promise<void>;
  /** The client's name and version from `initialize`, when it sent them. */
  clientInfo?: { name: string; version: string };
  /** The JSON-RPC id of this call. */
  requestId: string | number;
  /**
   * When the call must be finished by, on the monotonic clock
   * (`performance.now()` milliseconds), so a sleep or a wall-clock change
   * does not move it: the call's time limit (call-time-limit.ts), for see,
   * act, extract, judge, compare and diagnose. `Infinity` otherwise, and
   * when that limit is off (`timeout_ms: 0`): MCP clients do not tell
   * the server how long they will wait. When the limit passes, `signal`
   * aborts.
   */
  deadline: number;
}

/**
 * One tool. `C` is the kind of block its replies may hold: text unless the
 * tool declares `ToolDefinition<ToolContent>` because it can reply with an
 * image.
 */
export interface ToolDefinition<C extends ToolContent = TextContent> {
  /** Tool name as exposed over MCP `tools/list`. */
  name: string;
  /** One-line human description. Shown in MCP clients. */
  description: string;
  /**
   * Raw JSON Schema for the tool's `arguments`. Must match the shape
   * MCP clients can validate locally (object with `properties`,
   * optionally `required`).
   */
  inputSchema: Record<string, unknown>;
  /**
   * Arguments that clients are shown in fewer words than `inputSchema` has,
   * where those would repeat what stands next to them. A call is still
   * checked against `inputSchema`.
   */
  shownArgs?: Record<string, Record<string, unknown>>;
  /** Discrimination for client UX and `list_capabilities`. */
  kind: ToolKind;
  /**
   * Optional pointer into `docs/schemas/`. When set, `list_capabilities`
   * surfaces this so AI clients can fetch the JSON Schema and validate
   * / generate against it.
   */
  resultSchema?: string;
  /**
   * Whether the result cache will key on this tool's inputs.
   * `false` for state-changing tools (act), heavyweight presets
   * (audit_url / explore_url), and tools whose value comes from
   * sub-call hits (compare's judge sub-calls cache transparently).
   */
  cacheable: boolean;
  /** Static cost band — see `ToolCostEstimate`. */
  costEstimateUsd: ToolCostEstimate;
  /** Effects this handler can produce. */
  sideEffects: readonly ToolSideEffect[];
  /**
   * MCP annotations that override what `sideEffects` implies, for an effect
   * the side-effect list cannot express. See `toolAnnotations`.
   */
  annotations?: Partial<ToolAnnotations>;
  /** Static dependencies — see `ToolRequirements`. */
  requires: ToolRequirements;
  /**
   * Refuse a call whose arguments do not match `inputSchema`, instead of
   * running it. The original tools leave this unset: they run as before and
   * the reply lists the problems (arg-check.ts). New tools set it.
   */
  strictArgs?: boolean;
  /**
   * Tool body. Receives the raw MCP arguments and, when called through the
   * server, the call's context; returns a ToolResult.
   */
  handler: (args: Record<string, unknown>, ctx?: ToolCallContext) => Promise<ToolResult<C>>;
}

/**
 * The tools a server offers. `C` is the kind of block their replies may
 * hold: text unless a registered tool can reply with an image.
 */
export class ToolRegistry<C extends ToolContent = TextContent> {
  private readonly tools = new Map<string, ToolDefinition<C>>();

  register(def: ToolDefinition<C>): void {
    if (this.tools.has(def.name)) {
      throw new Error(`tool already registered: ${def.name}`);
    }
    this.tools.set(def.name, def);
  }

  registerAll(defs: readonly ToolDefinition<C>[]): void {
    for (const d of defs) this.register(d);
  }

  get(name: string): ToolDefinition<C> | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Stable insertion-ordered list. */
  list(): ToolDefinition<C>[] {
    return Array.from(this.tools.values());
  }

  size(): number {
    return this.tools.size;
  }

  /**
   * Build the MCP `tools/list` payload subset (drops handler, keeps the
   * fields a client needs to render and validate). `kind` is included so
   * clients aware of the primitive/preset/meta split can group accordingly;
   * unaware clients ignore it.
   */
  describe(): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    kind: ToolKind;
    resultSchema?: string;
  }> {
    return this.list().map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.inputSchema,
      kind: d.kind,
      ...(d.resultSchema ? { resultSchema: d.resultSchema } : {}),
    }));
  }
}
