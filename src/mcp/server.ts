#!/usr/bin/env node
/**
 * PixelCheck — MCP Server
 *
 * Exposes PixelCheck's browser primitives + audit preset as a Model Context
 * Protocol server over stdio so any MCP-aware client (Claude Code, Cursor,
 * Cline, Continue, Zed agent, Claude Desktop, etc.) can give an AI agent
 * real eyes and hands on the web without leaving its workflow.
 *
 * Architecture:
 *   server.ts       — transport lifecycle + dispatcher (this file)
 *   registry.ts     — ToolRegistry + ToolDefinition shape
 *   result.ts       — ToolResult helpers (text / error / stamped)
 *   helpers.ts      — argument coercion + persona resolution
 *   tools/<name>.ts — one file per tool, exports ToolDefinition
 *
 * Tools registered (kind in parens):
 *   - audit_url         (preset)    — full audit pipeline against a URL
 *   - explore_url       (preset)    — autonomous agent run with a goal
 *   - see               (primitive) — one-shot navigation snapshot (N-1)
 *   - act               (primitive) — execute a sequence of actions (N-2)
 *   - session           (meta)      — the browsers see and act keep open, and their saved sign-ins
 *   - handoff           (meta)      — give a session's browser window to a person
 *   - wait_for_human    (meta)      — wait until that person is done
 *   - extract           (primitive) — schema-bound structured extraction (N-4)
 *   - judge             (primitive) — rubric-driven page critic (N-8)
 *   - compare           (primitive) — A/B page comparison (N-3)
 *   - diagnose          (preset)    — holistic page-health diagnosis (PR-E / ADR-034)
 *   - list_personas     (meta)      — enumerate installed personas
 *   - list_scenarios    (meta)      — enumerate installed scenarios
 *   - list_capabilities (meta)      — self-describe the MCP server
 *   - calibrate_critic  (meta)      — run the critic calibration gate
 *   - get_last_report   (meta)      — read the most recent audit summary
 *   - job_status        (meta)      — a long call that replied before it was done, and its result
 *   - job_cancel        (meta)      — stop one
 *   - doctor            (meta)      — diagnose / self-heal the environment
 *   - run_tests         (preset)    — run the project's Playwright tests
 *
 * Adding a new tool: drop a file under `src/mcp/tools/<name>.ts` exporting
 * a `ToolDefinition`, then push it into the `ALL_TOOLS` array below.
 *
 * Registration example for Claude Code ~/.mcp.json:
 *   {
 *     "mcpServers": {
 *       "pixelcheck": {
 *         "command": "pixelcheck-mcp"
 *       }
 *     }
 *   }
 */

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type Implementation,
  type ServerNotification,
  type ServerRequest,
  type ServerResult,
} from "@modelcontextprotocol/sdk/types.js";
import { getLogger, registerSecret } from "../core/logger.js";
import { buildRedactPatterns } from "../core/secrets.js";
import { withCostRun } from "../core/cost-guard.js";
import { BrowserArgumentError } from "../core/browser/browser-name.js";
import { cancelledBrowsersClosed } from "../core/browser/close-on-cancel.js";
import { runInCallScope } from "../core/call-scope.js";
import { argNotice, argProblems, argRefusal } from "./arg-check.js";
import { browserRefusal } from "./browser-arg.js";
import { simulationRefusal } from "./simulation.js";
import { boundArgs, boundsNotice } from "./bounded-args.js";
import { errorResult, type TextContent, type ToolContent, type ToolResult } from "./result.js";
import { clipFirstLine, describeError } from "../core/error-text.js";
import { replyWithoutKnownSecrets } from "../core/known-secrets.js";
import { markQuotes, newPageTextMarker } from "./page-text.js";

/**
 * The reply when a tool handler throws (a bad argument, a blocked address,
 * an unexpected fault). Its first line says what failed and what to do
 * next, without colour codes or Playwright's call log, in at most 200
 * characters; detail lines follow. The parts that quote the page or a
 * model's reply are fenced as page text from `url`. What a browser session
 * refuses is said whole, with its code: it ends with what to do next. So is
 * what an audit by the calling AI refuses, and what is wrong with a job's id.
 */
export function thrownToolError(name: string, err: unknown, url?: unknown): ToolResult {
  if (err instanceof SessionError) return errorResult(`${name} failed: ${err.code}: ${err.message}`);
  if (err instanceof SessionArgumentError || err instanceof BrowserArgumentError || err instanceof CallerAuditError || err instanceof JobError) {
    return errorResult(`${name} failed: ${err.message}`);
  }
  const text = `${name} failed: ${describeError(err)}`;
  const marker = newPageTextMarker();
  const fenced = markQuotes(text, (quoted) => marker.wrap(quoted, typeof url === "string" ? url : ""), { fitFirstLine: true });
  return errorResult(fenced === text ? clipFirstLine(text) : fenced);
}
import { CallerAuditError } from "../core/caller-audit/store.js";
import { reportStarted } from "../core/jobs/progress.js";
import { processJobs } from "../core/jobs/runner.js";
import { JobError } from "../core/jobs/store.js";
import { getPackageVersion, PACKAGE_JSON_PATH } from "../core/version.js";
import { securePixelcheckHome } from "../core/home-dir.js";
import { SessionArgumentError, SessionError, stopBrowserSessions, sweepAbandonedSessions } from "../core/session/index.js";
import { sweepAtStart } from "../core/temp-dir.js";
import { ToolRegistry, type ToolCallContext, type ToolDefinition } from "./registry.js";
import { auditUrlTool } from "./tools/audit-url.js";
import { exploreUrlTool } from "./tools/explore-url.js";
import { seeTool } from "./tools/see.js";
import { actTool } from "./tools/act.js";
import { extractTool } from "./tools/extract.js";
import { judgeTool } from "./tools/judge.js";
import { compareTool } from "./tools/compare.js";
import { diagnoseTool } from "./tools/diagnose.js";
import { listPersonasTool } from "./tools/list-personas.js";
import { listScenariosTool } from "./tools/list-scenarios.js";
import { listCapabilitiesTool } from "./tools/list-capabilities.js";
import { calibrateCriticTool } from "./tools/calibrate-critic.js";
import { getLastReportTool } from "./tools/get-last-report.js";
import { doctorTool } from "./tools/doctor.js";
import { sessionTool } from "./tools/session.js";
import { handoffTool, waitForHumanTool } from "./tools/handoff.js";
import { runTestsTool } from "./tools/run-tests.js";
import { jobCancelTool, jobStatusTool } from "./tools/job.js";
import { answerInTime, mayBecomeJob, type JobOptions } from "./job-calls.js";
import { toMcpTool } from "./annotations.js";
import { policyFromEnv } from "../core/net-guard/policy.js";
import { blockedNotice, closeScope, failedNotice, runWithNetGuard } from "../core/net-guard/scope.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { CLIENT_GONE_LIMIT_MS, exitServer, SESSION_CLOSE_GRACE_MS, Shutdown, watchForClient } from "./shutdown.js";
import { exitOnStopSignals } from "./signal-exit.js";
import { exitWhenStdoutCloses } from "./stdout-close.js";
import { makeDataNotice, modelToolNames } from "./data-notice.js";
import { PageCallQueue } from "./page-call-queue.js";
import { callTimeLimit, runWithinCallLimit } from "./call-time-limit.js";
import {
  makeInstalledVersionCheck,
  parseServerArgs,
  serverHelp,
  settingProblems,
  startupLines,
  withNotice,
} from "./startup.js";

const log = getLogger("mcp.server");

// Wire env-derived secrets into the logger redaction layer at module load,
// before any tool handler can fire. Done at module level (not inside
// runMcpServer) so any dynamic import path also picks it up.
for (const p of buildRedactPatterns([])) registerSecret(p);

/**
 * The canonical tool catalog. Order is preserved in `tools/list` output.
 * Exported so unit tests can iterate and assert per-tool invariants
 * without spinning up the transport.
 */
export const ALL_TOOLS: readonly ToolDefinition<ToolContent>[] = [
  auditUrlTool,
  exploreUrlTool,
  seeTool,
  actTool,
  sessionTool,
  handoffTool,
  waitForHumanTool,
  extractTool,
  judgeTool,
  compareTool,
  diagnoseTool,
  listPersonasTool,
  listScenariosTool,
  listCapabilitiesTool,
  calibrateCriticTool,
  getLastReportTool,
  doctorTool,
  runTestsTool,
  jobStatusTool,
  jobCancelTool,
];

/** Build a fresh registry containing every shipped tool. */
export function buildDefaultRegistry(): ToolRegistry<ToolContent> {
  const registry = new ToolRegistry<ToolContent>();
  registry.registerAll(ALL_TOOLS);
  return registry;
}

// Install global process guards exactly once. The MCP server is a
// long-lived stdio process (it outlives any single tool call), so a
// single stray async rejection must not take it — and every other
// in-flight tool call — down. Guarded by a module flag so repeated
// runMcpServer() calls (the test suite spins it up many times) don't
// stack duplicate listeners and trip MaxListenersExceededWarning.
let processGuardsInstalled = false;

/**
 * Last-resort process-level guards for the long-lived MCP server (D2-L2).
 *
 * - `unhandledRejection`: under Node's default policy an unhandled
 *   promise rejection terminates the process. For a stdio MCP server the
 *   common source is fire-and-forget browser callbacks (screencast frame
 *   handlers, CDP event listeners) whose promises reject *after* the
 *   originating tool call has already returned and reported its own
 *   failure. We log and keep serving instead of tearing down every other
 *   concurrent tool call.
 * - `uncaughtExceptionMonitor`: an uncaught exception leaves the process
 *   in an undefined state — Node is explicit that you must not resume
 *   normal operation after one. We therefore do NOT swallow it; the
 *   monitor lets us emit a structured fatal log (with stack) and then
 *   Node's default handler still terminates with a non-zero exit so a
 *   supervising MCP client restarts us cleanly.
 *
 * Idempotent and exported for unit testing.
 */
export function installProcessGuards(): void {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;

  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    log.error(
      { err: err.message, stack: err.stack },
      "unhandledRejection in MCP server — ignored, server kept alive",
    );
  });

  process.on("uncaughtExceptionMonitor", (err) => {
    log.fatal(
      { err: err.message, stack: err.stack },
      "uncaughtException in MCP server — process will terminate",
    );
  });
}

/**
 * Add the server's notices to a tool reply, each as its own text block
 * after the result: first the one-time note on where page content went
 * (only on a reply that billed a model call), then the reconnect notice
 * while the installed version differs from the running one.
 */
export function finishReply<C extends ToolContent>(
  name: string,
  result: ToolResult<C>,
  dataNotice: (name: string, result: ToolResult<ToolContent>) => string | null,
  installedVersionNotice: () => string | null,
): ToolResult<C | TextContent> {
  const withData = withNotice(result, dataNotice(name, result));
  return withoutSecrets(withNotice(withData, installedVersionNotice()));
}

type CallExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * The context of one tool call, from what the MCP SDK hands a request
 * handler. `clientInfo` is what the client sent in `initialize`.
 */
export function toolCallContext(
  extra: CallExtra,
  clientInfo: Implementation | undefined,
): ToolCallContext {
  const progressToken = extra._meta?.progressToken;
  let lastProgress = Number.NEGATIVE_INFINITY;
  const sendProgress = async (progress: number, total?: number, message?: string) => {
    if (progressToken === undefined || extra.signal.aborted) return;
    // MCP requires progress to grow; `!(a > b)` also drops NaN.
    if (!(progress > lastProgress)) return;
    lastProgress = progress;
    try {
      await extra.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message !== undefined ? { message } : {}),
        },
      });
    } catch (err) {
      log.debug(
        { err: err instanceof Error ? err.message : String(err) },
        "progress notification not sent",
      );
    }
  };
  return {
    signal: extra.signal,
    sendProgress,
    ...(clientInfo ? { clientInfo: { name: clientInfo.name, version: clientInfo.version } } : {}),
    requestId: extra.requestId,
    deadline: Number.POSITIVE_INFINITY,
  };
}

/** Last of all, whatever tool made it and whatever page it is about: no value of the user's password store is in a reply. */
function withoutSecrets<C extends ToolContent>(result: ToolResult<C>): ToolResult<C> {
  const content = result.content.map((block) => {
    const text = block.type === "text" ? replyWithoutKnownSecrets(block.text) : undefined;
    return text === undefined || (block as TextContent).text === text ? block : { ...block, text };
  });
  return content.every((block, i) => block === result.content[i]) ? result : { ...result, content };
}

/**
 * The `tools/call` handler: runs the named tool with the call's context,
 * turns a throw into an error reply, and adds the server's notices.
 *
 * Every call runs inside its own cost scope (AsyncLocalStorage), so two
 * calls served at once by this process keep separate per-run counters and
 * one call's spend never counts against another's run cap. The daily
 * ledger is still shared (and write-locked).
 *
 * Calls to tools that open pages run at most four at once; the rest wait
 * their turn in the order they arrived (page-call-queue.ts). A call to
 * see, act, extract, judge, compare or diagnose is stopped when its time
 * limit passes, and a stopped or cancelled call is waited for only briefly
 * (call-time-limit.ts).
 *
 * A call that may take minutes replies after 45 s at the latest and goes on
 * as a job (job-calls.ts). All of the above holds for its work, whether the
 * reply has been sent or not.
 *
 * The SDK's ServerResult union also covers task and progress shapes that
 * a tool reply never takes, hence the cast on the way out.
 */
export function makeCallToolHandler(
  registry: Pick<ToolRegistry<ToolContent>, "get">,
  clientInfo: () => Implementation | undefined,
  dataNotice: (name: string, result: ToolResult<ToolContent>) => string | null,
  installedVersionNotice: () => string | null,
  jobOptions: JobOptions = {},
): (req: CallToolRequest, extra: CallExtra) => Promise<ServerResult> {
  const pageCalls = new PageCallQueue();
  return async (req, extra) => {
    const { name, arguments: given = {} } = req.params;
    const work = (ctx: ToolCallContext): Promise<ToolResult<ToolContent>> => withCostRun(async () => {
      let result: ToolResult<ToolContent>;
      let problems: string[] = [];
      let bounds: string[] = [];
      // Every browser context the call opens goes through the network guard
      // (src/core/net-guard), and what it refused is said in the reply.
      const guard = runWithNetGuard(policyFromEnv(), async (): Promise<ToolResult<ToolContent>> => {
        const tool = registry.get(name);
        const { args, notes } = tool ? boundArgs(tool, given) : { args: given, notes: [] };
        bounds = notes;
        const refusal = tool ? (tool.strictArgs ? argRefusal(tool, args) : (simulationRefusal(tool, args) ?? browserRefusal(tool, args))) : null;
        if (tool && !tool.strictArgs) problems = argProblems(tool, args);
        if (refusal) return errorResult(refusal);
        // The call scope carries the cancel signal to the browser launcher,
        // the model client and the result cache (see call-scope.ts). A call
        // that opens pages first waits for a place (page-call-queue.ts),
        // then runs under its time limit (call-time-limit.ts), which aborts
        // that signal too.
        return tool
          ? await pageCalls.run(
              tool,
              ctx.signal,
              () => {
                reportStarted();
                return runWithinCallLimit(callTimeLimit(tool, args), ctx, (callCtx) =>
                  runInCallScope(callCtx.signal, () => tool.handler(args, callCtx)),
                );
              },
              args,
            )
          : errorResult(`unknown tool: ${name}`);
      });
      try {
        result = await guard.result;
      } catch (err) {
        result = thrownToolError(name, err, given.url);
      } finally {
        await closeScope(guard.scope);
      }
      // Arguments the tool could not use: listed after its own blocks and
      // before the server's notices, never corrected (arg-check.ts). Only
      // numbers out of range are, each with a note (bounded-args.ts).
      const checked = withNotice(withNotice(result, argNotice(name, problems)), boundsNotice(name, bounds));
      const refused = withNotice(checked, blockedNotice(guard.scope.blocked, guard.scope.policy.invalidHosts) ?? null);
      // What the upstream proxy could not carry, naming the proxy, not the page.
      const guarded = withNotice(refused, failedNotice(guard.scope.failed) ?? null);
      return finishReply(name, guarded, dataNotice, () => null);
    });
    const ctx = toolCallContext(extra, clientInfo());
    const reply = mayBecomeJob(name, given) ? await answerInTime(name, ctx, work, jobOptions) : await work(ctx);
    // Said about the server as it is when the reply is sent, not when the work ended.
    return withNotice(reply, installedVersionNotice()) as unknown as ServerResult;
  };
}

export async function runMcpServer(jobOptions: JobOptions = {}): Promise<void> {
  installProcessGuards();
  const shutdown = new Shutdown();
  exitOnStopSignals({ finish: () => shutdown.stop(), exit: exitServer });
  exitWhenStdoutCloses({ exit: exitServer });
  watchForClient({ onGone: (why) => shutdown.leave(why, 0, CLIENT_GONE_LIMIT_MS) });
  const version = getPackageVersion();
  // stderr, not the logger: this line is for a person, whatever LOG_LEVEL
  // says, and stdout belongs to the protocol.
  for (const line of [...startupLines(version, Boolean(process.stdin.isTTY)), ...settingProblems()]) {
    process.stderr.write(`${line}\n`);
  }
  const installedVersionNotice = makeInstalledVersionCheck(PACKAGE_JSON_PATH, version);
  const dataNotice = makeDataNotice(modelToolNames(ALL_TOOLS));

  const server = new Server(
    { name: "pixelcheck", version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  // Closing the connection cancels every call in flight and takes no new one.
  // A job goes on when its call has replied, so it is stopped by itself. A
  // call can end before the browser its cancel is closing.
  shutdown.onStop(async () => {
    const jobsStopped = processJobs().stopAll();
    await server.close();
    await jobsStopped;
    await cancelledBrowsersClosed();
  });
  shutdown.onStop(() => stopBrowserSessions(SESSION_CLOSE_GRACE_MS));

  const registry = buildDefaultRegistry();

  // List tools. Map down to the spec-compliant subset plus annotations
  // derived from each tool's side effects; `kind` and `resultSchema` live
  // on the registry record but are not part of the MCP `Tool` shape, so we
  // don't leak them to clients that may strict-validate.
  // `list_capabilities` will surface the richer fields.
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: registry.list().map(toMcpTool),
  }));

  // Dispatch tool calls, each with its own context (cancel signal,
  // progress, client, request id, deadline).
  const callTool = makeCallToolHandler(registry, () => server.getClientVersion(), dataNotice, installedVersionNotice, jobOptions);
  server.setRequestHandler(CallToolRequestSchema, (req, extra) => shutdown.track(callTool(req, extra)));

  // Lazy prune of stale primitive artifact dirs.
  // At-most-once-per-24h via prune-stamp.json so we don't burn CPU on
  // every MCP-server connect. Failures are logged and ignored — prune
  // is a janitor task, never block server start.
  try {
    const { pruneIfStale } = await import("../core/artifacts-prune.js");
    const result = pruneIfStale();
    if (result) {
      log.info(
        {
          totalDeleted: result.totalDeleted,
          totalBytesFreed: result.totalBytesFreed,
        },
        "lazy-pruned stale primitive artifacts",
      );
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "lazy artifact prune failed",
    );
  }

  // Earlier versions left the data directory readable by other users.
  // Best effort: never block server start.
  try {
    securePixelcheckHome();
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "could not check data directory permissions",
    );
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // The browsers first: a folder is not deleted while one is using it.
  void sweepAbandonedSessions().then(sweepAtStart);
}

// ─────────────────────────────────────────────────────────────
// Entry point (when invoked as a binary)
// ─────────────────────────────────────────────────────────────

// ESM "is this the main module" check.
//
// `import.meta.url` is always a percent-encoded forward-slash URL
// (`file:///D:/a/.../server.js` on Windows). `process.argv[1]` is
// the platform-native path (`D:\a\...\server.js` on Windows). The
// naive `\`file://${process.argv[1]}\`` template only matches on
// POSIX — on Windows it produces `file://D:\a\...` (backslashes,
// only two slashes after `file:`) and the comparison ALWAYS fails.
// Result: the MCP server's entry-point branch never runs on Windows,
// every stdio MCP client sees the process exit immediately with
// "MCP error -32000: Connection closed" or a request timeout.
//
// `pathToFileURL` is Node's canonical conversion that handles drive
// letters, backslashes, and percent-encoding consistently across
// platforms — the standard ESM entry-check pattern.
//
// It is not enough on its own. npm installs `pixelcheck-mcp` on macOS
// and Linux as a symlink (`node_modules/.bin/pixelcheck-mcp` →
// `../pixelcheck/dist/mcp/server.js`), and so do global installs and
// `npx -p pixelcheck pixelcheck-mcp`. Node keeps the link path in
// `process.argv[1]` but names the main module by its real path, so the
// URLs differ and the process exited 0 without serving. Compare the
// real path as well.
export function isMainModule(moduleUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined || argv1 === "") return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

const mode = isMainModule(import.meta.url, process.argv[1])
  ? parseServerArgs(process.argv.slice(2))
  : null;
if (mode === "version") {
  process.stdout.write(`${getPackageVersion()}\n`);
} else if (mode === "help") {
  process.stdout.write(serverHelp(getPackageVersion()));
} else if (mode === "serve") {
  runMcpServer().catch((err) => {
    log.fatal(
      {
        err: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
      `MCP server crashed`,
    );
    process.exit(1);
  });
}
