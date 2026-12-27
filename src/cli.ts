#!/usr/bin/env node
/* eslint-disable no-console -- CLI output layer: console IS the user-facing
   product here, not a stray debug leak. Library code (src/core, src/agent)
   keeps no-console as an error and routes through the logger. */
import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { loadProjectConfig, validateEnv } from "./core/config.js";
import { ScenarioSchema, type NetworkGuardSummary } from "./core/types.js";
import { loadPersonas } from "./core/persona.js";
import { loadScenarios, buildExecutionMatrix, fillMatrixStartUrls } from "./core/scenario.js";
import { runAudit } from "./core/runner.js";
import { checkedTag } from "./core/run-dir.js";
import {
  writeJsonReport,
  writeHtmlReport,
  writeMarkdownSummary,
} from "./core/reporter.js";
import { writeSpaReport } from "./core/reporter-spa.js";
import { writePdfReport } from "./core/reporter-pdf.js";
import {
  writeJunitXmlReport,
  writeSarifReport,
  writeJsonLinesReport,
  writeGithubAnnotationsReport,
  detectCiEnvironment,
  renderGithubAnnotations,
  resolveCiFormats,
} from "./core/ci-reporters.js";
import { notifySlack, notifyTelegram } from "./core/notify.js";
import { preflightUrls } from "./core/url-preflight.js";
import { networkGuardLines, RunGuard, type NetGuardMode } from "./core/net-guard/run-guard.js";
import { writtenUrls } from "./core/written-urls.js";
import { resolvePersonaSecrets } from "./core/persona.js";
import { buildRedactPatterns, getStripeSecrets, redact, redactDeep } from "./core/secrets.js";
import { failedStepLines } from "./core/step-problems.js";
import {
  saveAuditToHistory,
  loadHistory,
  diffRuns,
  listHistoryPersonas,
  listHistoryProjects,
  HistoryFileError,
} from "./core/history.js";
import { terminalErrorReason } from "./core/retry.js";
import { writeTrendsDashboard } from "./core/reporter-trends.js";
import { EXPORT_FORMATS, exportTrends } from "./core/trends-export.js";
import {
  averageUnitScore,
  isRunScored,
  isUnitScored,
  NOT_SCORED_TEXT,
} from "./core/unit-score.js";
import { unevaluatedUnits } from "./core/unevaluated.js";
import {
  renderDiffHtml,
  renderDiffJson,
  renderDiffMarkdown,
  writeDiffReport,
  type DiffReportFormat,
} from "./core/reporter-diff.js";
import { normaliseLocale, type Locale } from "./core/i18n.js";
import { registerSecret } from "./core/logger.js";
import { DEFAULT_MODELS } from "./core/models.js";
import { runDoctor, renderDoctorReport } from "./commands/doctor.js";
import { exitCodeFor } from "./commands/doctor-sections.js";
import {
  ensureFfmpeg,
  ensureHeadlessShell,
  installFullChromium,
  resolveHeadlessShell,
} from "./core/browser-install.js";
import { pixelcheckHome, securePixelcheckHome } from "./core/home-dir.js";
import { loadGlobalEnvFile } from "./core/global-env.js";
import { loadProjectEnvFile } from "./core/project-env.js";
import {
  findLatestReport,
  loadAuditReport,
  runExplain,
  renderExplainText,
  renderExplainJson,
} from "./commands/explain.js";
import {
  generateCompletion,
  SUPPORTED_SHELLS,
  type Shell,
} from "./commands/completions.js";
import { INSTALL_COMPONENTS, installAll, installComponent, type ComponentInstall } from "./commands/install-components.js";
import { recordCommand, type RecordCommandOptions } from "./commands/record.js";
import { secretAddCommand, secretListCommand, secretRemoveCommand, terminalPrompt, type SecretAddOptions } from "./commands/secret.js";
import { addStepCommands, terminalIo } from "./commands/step.js";
import { testCommand, type TestCommandOptions } from "./commands/test.js";
import {
  runInitInteractive,
  writeSampleScenario,
} from "./commands/init-interactive.js";
import { ensureConsent } from "./core/consent.js";
import { MissingKeyError, modelWork, requireAgentFor } from "./core/needs-agent.js";
import { getPackageVersion } from "./core/version.js";

// Both env files are parsed with dotenv.parse, which writes nothing.
// `dotenv.config()` without `quiet: true` writes a "[dotenv@17] injecting
// env (N) from .env" line to stdout, which breaks any consumer that parses
// CLI stdout (and would corrupt MCP stdio JSON-RPC frames if this path were
// ever shared with the MCP server entry).
//
// Load order: the project `.env` (cwd) first, then `~/.pixelcheck/.env` as a
// fallback. Neither overrides a var already present in the environment, so
// precedence is:
//   shell env  >  ./.env  >  ~/.pixelcheck/.env
// The home fallback is what lets a GLOBAL install (`npm i -g pixelcheck`) find
// ANTHROPIC_API_KEY without a `.env` in every project directory. Only
// PixelCheck's own settings load from it (see global-env.ts); the project
// `.env` loads whole, except an ANTHROPIC_BASE_URL that would send a key from
// elsewhere to another server, and variables that make the browser load
// other code (see project-env.ts).
const globalEnvFile = path.join(pixelcheckHome(), ".env");
const projectEnvFile = path.join(process.cwd(), ".env");
loadProjectEnvFile(projectEnvFile);
loadGlobalEnvFile(globalEnvFile);

// Register all known env-derived secrets with the logger redaction layer
// before any log emission.
for (const p of buildRedactPatterns([])) registerSecret(p);

function safeError(...args: unknown[]): void {
  const patterns = buildRedactPatterns([]);
  const safeArgs = args.map((a) =>
    typeof a === "string" ? redact(a, patterns) : a,
  );
  console.error(...safeArgs);
}

/**
 * Resolve the path to the personas/ directory bundled with the npm package.
 *
 * When running from a globally-installed `pixelcheck`, `import.meta.url`
 * resolves to `<...>/node_modules/pixelcheck/dist/cli.js`. The bundled
 * personas live one level up at `<...>/node_modules/pixelcheck/personas/`.
 *
 * Returns null if the bundled directory cannot be found (e.g., a build
 * artefact running before `personas/` was added to `files: [...]` in
 * package.json — would have been the v1.0.0 shipping bug, fixed in v1.0.1).
 */
function resolveBundledPersonas(): string | null {
  try {
    const candidate = fileURLToPath(new URL("../personas", import.meta.url));
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // import.meta.url may not be a file URL in some bundling scenarios
  }
  return null;
}

/**
 * Count YAML files in a directory. Returns 0 if dir is missing.
 * Used by `pixelcheck init` to surface the actual number of bundled
 * personas in its post-scaffold message; the count used to be hardcoded.
 */
function countYamlFiles(dir: string | null): number {
  if (!dir) return 0;
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).length;
  } catch {
    return 0;
  }
}

/**
 * Resolve a personas directory: prefer the user-supplied path, fall back to
 * the bundled personas/ shipped with the npm package. Returns the resolved
 * absolute path; if neither exists, returns the resolved user path so the
 * downstream loadPersonas() throws its standard "directory not found" error.
 *
 * Since v1.0.1, every loadPersonas() call site goes through this so a
 * fresh `npm install pixelcheck` user without a project-local personas/ dir
 * still gets the 18 bundled personas instead of [FATAL] crashing.
 */
function resolvePersonasPath(userPath: string): string {
  const resolved = path.resolve(userPath);
  if (fs.existsSync(resolved)) return resolved;
  const bundled = resolveBundledPersonas();
  if (bundled) return bundled;
  return resolved; // will throw friendly "Personas directory not found"
}

const GUARD_HELP =
  "Do not run without the network guard, which keeps pages from reaching private and local addresses you did not name " +
  "(default: on, except behind a proxy it cannot use)";
const NO_GUARD_HELP = "Turn the network guard off: pages may reach every address this machine can";

const program = new Command();

program
  .name("pixelcheck")
  .description(
    "MCP-first browser primitives for AI agents — real eyes and hands on the web. Local-first. Vendor-agnostic.",
  )
  .version(getPackageVersion());

program
  .command("run", { isDefault: true })
  .description("Run an audit")
  .option(
    "--project <dir>",
    "Project directory containing config.yaml + scenarios/ (and optionally personas/)",
  )
  .option("-c, --config <path>", "Project config file", "config.yaml")
  .option(
    "-p, --personas <dir>",
    "Personas directory",
    "personas",
  )
  .option(
    "-s, --scenarios <dir>",
    "Scenarios directory",
    "scenarios",
  )
  .option("-o, --out <dir>", "Output base dir", "reports")
  .option("--scenario <id>", "Run only this scenario id (repeatable)", collect, [])
  .option("--persona <id>", "Run only this persona id (repeatable)", collect, [])
  .option("-j, --concurrency <n>", "Parallel units", parseIntOpt)
  .option("--budget <usd>",
    "Soft cap: no new unit starts once spend reaches this. Units already " +
      "running finish, so the total can exceed it by up to one batch.",
    parseFloatOpt,
  )
  .option("--headed", "Visible browser (debug)", false)
  .option("--tag <tag>", "Tag for this run", runTagOpt, "manual")
  .option("--baseline <dir>", "Visual regression baseline directory", "baselines")
  .option("--no-baseline", "Disable visual regression diff")
  .option("--trace", "Record Playwright trace for each unit", false)
  .option("--observe", "Start live observer dashboard", false)
  .option("--observe-port <port>", "Observer dashboard port", parseIntOpt)
  .option("--mode <mode>", "Filter scenarios by mode: scripted | autonomous")
  .option("--dry-run", "Validate config + matrix only", false)
  .option(
    "--no-preflight",
    "Skip URL pre-flight HEAD probe (default: probe enabled)",
  )
  .option(
    "--min-score <n>",
    "Quality gate: exit code 3 if overall score is below this threshold (0-10). Distinct from a scenario failure (exit 1).",
    parseFloatOpt,
  )
  .option(
    "--ci-format <formats>",
    "Comma-separated CI output formats: junit,sarif,jsonl,gha,all,none (default: auto — emit all when CI is detected)",
  )
  .option(
    "--no-pdf",
    "Skip PDF report generation (default: generate audit.pdf for stakeholder distribution)",
  )
  .option(
    "--locale <code>",
    "Report language: en | zh-CN | ja | es | de (default: en, or project config's default_locale)",
  )
  .option(
    "--auto-consent",
    "Skip first-run privacy consent prompt (also AUDIT_AUTO_CONSENT=1). Use only after reading PRIVACY.md.",
    false,
  )
  .option(
    "--no-redact-inputs",
    "Disable automatic password/secret/token field redaction in screenshots. NOT recommended for production audits.",
  )
  .option("--guard", GUARD_HELP)
  .option("--no-guard", NO_GUARD_HELP)
  .option(
    "--allow-custom-handlers",
    "Load the files that `custom` steps name and run their code on this machine. Use it only with scenarios you trust. " +
      "Without it such a step fails.",
    false,
  )
  .action(async (opts) => {
    try {
      await runCommand(opts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Friendly catch for ANTHROPIC_API_KEY missing: rather
      // than dump a stack trace, point the user to console.anthropic.com
      // and the doctor command.
      if (
        err instanceof Error &&
        msg.includes("Missing required environment variables") &&
        msg.includes("ANTHROPIC_API_KEY")
      ) {
        safeError(chalk.red("\n[pixelcheck] ANTHROPIC_API_KEY not set."));
        safeError(
          chalk.gray(
            "  Get a key at https://console.anthropic.com → set " +
              "ANTHROPIC_API_KEY=sk-ant-...",
          ),
        );
        safeError(
          chalk.gray("  Run `pixelcheck doctor` to verify your environment."),
        );
        process.exit(1);
      }      // Neither is a fault: someone said no, or the run lacks a key it needs.
      if (err instanceof Error && ["ConsentDeclinedError", "MissingKeyError"].includes(err.name)) {
        safeError(chalk.yellow("\n[pixelcheck] " + msg));
        process.exit(1);
      }
      safeError(
        chalk.red("\n[FATAL]"),
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    }
  });

/**
 * Say when a run failed for environmental reasons rather than because the site
 * is bad.
 *
 * With the browser missing, every unit fails at launch and the summary reads
 * "FAIL 3 (3 critical issues), Cost: $0.000" — a verdict about the audited
 * site. The real cause reaches the JSON report ("Executable doesn't exist at
 * ...") but nobody reads that first, and $0.000 is the only thing on screen
 * suggesting nothing was audited at all. The product ships `install` and
 * `doctor --fix` for exactly this case and neither summary mentioned them.
 */
function reportEnvironmentFailures(audit: {
  results: Array<{
    issues: Array<{ description: string }>;
    steps: Array<{ error?: string }>;
  }>;
}): void {
  const counts = new Map<string, number>();
  for (const r of audit.results) {
    for (const text of [
      ...r.issues.map((i) => i.description),
      ...r.steps.map((s) => s.error ?? ""),
    ]) {
      const reason = terminalErrorReason(text);
      if (reason) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return;

  console.log("");
  console.log(
    chalk.yellow("  These results describe this machine, not the audited site."),
  );
  for (const [reason, count] of counts) {
    console.log(chalk.gray(`    ${reason} — ${count} occurrence(s)`));
  }
  console.log(
    chalk.gray(
      counts.has("browser executable missing")
        ? "    Fix: pixelcheck install   (or: pixelcheck doctor --fix)"
        : "    Run `pixelcheck doctor` to check the environment.",
    ),
  );
}

/**
 * Accept a run directory where a run id is expected.
 *
 * Every completed audit prints absolute paths to its reports, so a path is what
 * the user has to hand. `diff` wants the id — which is the directory's own
 * basename, making the two trivially interchangeable and the failure needlessly
 * confusing.
 */
function resolveRunId(value: string): string {
  const asPath = path.resolve(value);
  if (fs.existsSync(asPath) && fs.statSync(asPath).isDirectory()) {
    return path.basename(asPath);
  }
  return value;
}

/**
 * Accept either form of `--project` on the history-reading commands.
 *
 * `run` and `init` take a project *directory*; `history` and `trends` filter by
 * project *name*. Both are documented correctly in isolation, which is exactly
 * why the mismatch is easy to walk into: the natural next command after
 * `pixelcheck run --project projects/demo` is
 * `pixelcheck history --project projects/demo`, and that reported no history at
 * all while seven runs sat in the database.
 *
 * When the value points at a project directory, read the name out of its
 * config. Otherwise treat it as a name, as before.
 */
function resolveProjectFilter(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const asDir = path.resolve(value);
  if (!fs.existsSync(asDir) || !fs.statSync(asDir).isDirectory()) return value;
  for (const candidate of ["config.yaml", "config.yml"]) {
    const configPath = path.join(asDir, candidate);
    if (!fs.existsSync(configPath)) continue;
    try {
      const name = loadProjectConfig(configPath).project_name;
      if (name) return name;
    } catch {
      // An unreadable config is not this command's problem to report; fall
      // through and use the value as typed.
    }
  }
  return value;
}

/**
 * Explain an empty result instead of stating it.
 *
 * A filter that matches nothing looks identical to having no history, and the
 * two need completely different responses from the reader.
 */
function reportNoHistory(reportsDir: string, filter: string | undefined): void {
  const known = listHistoryProjects(reportsDir);
  if (known.length === 0) {
    console.log(
      chalk.yellow(`No audit history found in ${reportsDir}.`),
    );
    console.log(
      chalk.gray("  Run an audit first: pixelcheck run --project <dir>"),
    );
    return;
  }
  if (filter && !known.includes(filter)) {
    console.log(
      chalk.yellow(`No runs recorded for project "${filter}".`),
    );
    console.log(
      chalk.gray(`  Projects in ${reportsDir}: ${known.join(", ")}`),
    );
    console.log(
      chalk.gray(
        "  --project takes a project name here, or a project directory.",
      ),
    );
    return;
  }
  console.log(chalk.yellow("No audit history found."));
}

/**
 * A command that shows the audit history ends, when history.db cannot be
 * read, with the error naming the file and what to do, not a stack trace.
 */
function exitOnHistoryFileError<A extends unknown[]>(
  action: (...args: A) => void,
): (...args: A) => void {
  return (...args: A) => {
    try {
      action(...args);
    } catch (err) {
      if (!(err instanceof HistoryFileError)) throw err;
      console.error(chalk.red(err.message));
      process.exit(1);
    }
  };
}

program
  .command("history")
  .description("Show audit history and quality trends")
  .option("-o, --out <dir>", "Reports directory", "reports")
  .option("-n, --limit <n>", "Number of recent runs to show", parseIntOpt)
  .option("--project <nameOrDir>", "Filter by project name, or a project directory")
  .action(exitOnHistoryFileError((histOpts: { out: string; limit?: number; project?: string }) => {
    const reportsDir = path.resolve(histOpts.out);
    const project = resolveProjectFilter(histOpts.project);
    const entries = loadHistory(reportsDir, {
      limit: histOpts.limit ?? 20,
      project,
    });
    if (entries.length === 0) {
      reportNoHistory(reportsDir, project);
      return;
    }
    console.log(
      chalk.cyan(
        `\n[pixelcheck] History (${entries.length} run${entries.length > 1 ? "s" : ""})\n`,
      ),
    );
    console.log(
      chalk.gray(
        "  Date        | Score | Pass | Warn | Fail | Issues | Cost    | Tag",
      ),
    );
    console.log(chalk.gray("  " + "-".repeat(80)));
    let anyUnscored = false;
    for (const e of entries) {
      const date = e.startedAt.split("T")[0] ?? e.startedAt.slice(0, 10);
      // A run with no scored unit stores 0; show it as not scored, not as 0.0.
      const scored = isRunScored(e);
      if (!scored) anyUnscored = true;
      const score = !scored
        ? chalk.gray("-")
        : e.overallScore >= 8
          ? chalk.green(e.overallScore.toFixed(1))
          : e.overallScore >= 5
            ? chalk.yellow(e.overallScore.toFixed(1))
            : chalk.red(e.overallScore.toFixed(1));
      console.log(
        `  ${date}  | ${score.padStart(14)}  | ${String(e.passCount).padStart(4)} | ${String(e.warnCount).padStart(4)} | ${String(e.failCount).padStart(4)} | ${String(e.totalIssues).padStart(6)} | $${e.totalCostUsd.toFixed(3).padStart(6)} | ${e.tag ?? "-"}`,
      );
    }
    if (anyUnscored) {
      console.log(chalk.gray(`\n  Score "-": ${NOT_SCORED_TEXT.toLowerCase()} (no unit in the run had a score).`));
    }
    console.log("");
  }));

program
  .command("trends")
  .description(
    "Generate a long-running quality trends dashboard (HTML) from history.db, or export the history as CSV or JSON",
  )
  .option("-o, --out <dir>", "Reports directory containing history.db", "reports")
  .option("--dashboard <path>", "Output path for the HTML file (default: <reports>/trends.html)")
  .option("-f, --format <format>", "html, or csv or json for one row per run (default: html)")
  .option("--output <path>", "Write to this file (default: <reports>/trends.html for html, standard output for csv and json)")
  .option("-n, --limit <n>", "Only the latest <n> runs (default: 100 for html, all for csv and json)", parseIntOpt)
  .option("--project <nameOrDir>", "Filter by project name, or a project directory")
  .option("--persona <id>", "Only the scores of this persona")
  .option(
    "--locale <code>",
    "Dashboard language: en | zh-CN | ja | es | de (default: en)",
  )
  .action(
    exitOnHistoryFileError((trendsOpts: {
      out: string;
      dashboard?: string;
      format?: string;
      output?: string;
      limit?: number;
      project?: string;
      persona?: string;
      locale?: string;
    }) => {
      const reportsDir = path.resolve(trendsOpts.out);
      const project = resolveProjectFilter(trendsOpts.project);
      const { persona, format = "html" } = trendsOpts;
      const refuse = (why: string): never => {
        console.error(chalk.red(why));
        process.exit(1);
      };
      const exported = EXPORT_FORMATS.find((f) => f === format);
      if (!exported && format !== "html") refuse(`trends: --format is html, csv or json, not "${format}".`);
      if (exported && trendsOpts.dashboard) refuse(`trends: --dashboard is for the HTML page. Use --output <path> with --format ${exported}.`);
      if (persona !== undefined) {
        const known = listHistoryPersonas(reportsDir, project);
        if (known.length > 0 && !known.includes(persona)) {
          refuse(`trends: no run scored a persona "${persona}". Personas with scores: ${known.join(", ")}.`);
        }
      }
      if (exported) {
        const entries = loadHistory(reportsDir, { limit: trendsOpts.limit ?? -1, project, persona });
        // On the error output, so that a file or a program that takes the
        // rows gets only rows.
        if (entries.length === 0) console.error(chalk.yellow(`No audit history found in ${reportsDir}${project ? ` for project "${project}"` : ""}.`));
        const text = exportTrends(entries, exported, persona);
        if (!trendsOpts.output) {
          process.stdout.write(text);
          return;
        }
        const file = path.resolve(trendsOpts.output);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        console.log(chalk.cyan(`\n[pixelcheck] ${entries.length} run${entries.length === 1 ? "" : "s"} written to:\n  ${file}\n`));
        return;
      }
      // A dashboard reporting "0 runs" looks like a finished artefact, so say
      // so on the way out rather than letting the file be the only signal.
      if (loadHistory(reportsDir, { limit: 1, project }).length === 0) {
        reportNoHistory(reportsDir, project);
      }
      const page = trendsOpts.output ?? trendsOpts.dashboard;
      const outPath = writeTrendsDashboard(reportsDir, {
        outPath: page ? path.resolve(page) : undefined,
        limit: trendsOpts.limit,
        project,
        persona,
        locale: trendsOpts.locale ? normaliseLocale(trendsOpts.locale) : undefined,
      });
      console.log(
        chalk.cyan(`\n[pixelcheck] Trends dashboard written to:\n  ${outPath}\n`),
      );
    }),
  );

program
  .command("diff <runA> <runB>")
  .description("Compare two audit runs")
  .option("-o, --out <dir>", "Reports directory", "reports")
  .option(
    "-f, --format <format>",
    "Output format: text | markdown | html | json (default: text)",
  )
  .option(
    "--output <path>",
    "Write the diff to this file instead of stdout (format inferred from extension when --format is not set)",
  )
  .option(
    "--max-issues <n>",
    "Cap on items shown in new/resolved issue lists (default 10)",
    parseIntOpt,
  )
  .option(
    "--locale <code>",
    "Diff language: en | zh-CN | ja | es | de (default: en)",
  )
  .action(
    exitOnHistoryFileError((
      runA: string,
      runB: string,
      diffOpts: {
        out: string;
        format?: string;
        output?: string;
        maxIssues?: number;
        locale?: string;
      },
    ) => {
      const reportsDir = path.resolve(diffOpts.out);
      const idA = resolveRunId(runA);
      const idB = resolveRunId(runB);
      const result = diffRuns(reportsDir, idA, idB);
      if (!result) {
        console.log(chalk.red(`No history for run "${idA}" or "${idB}".`));
        // Naming what is available turns a dead end into the next command.
        const known = loadHistory(reportsDir, { limit: 10 }).map((e) => e.id);
        if (known.length > 0) {
          console.log(chalk.gray(`  Recent runs in ${reportsDir}:`));
          for (const id of known) console.log(chalk.gray(`    ${id}`));
        } else {
          console.log(chalk.gray(`  No runs recorded in ${reportsDir} at all.`));
        }
        process.exit(1);
      }

      const format = (diffOpts.format ?? "text") as DiffReportFormat;
      const opts = {
        maxIssues: diffOpts.maxIssues,
        locale: diffOpts.locale ? normaliseLocale(diffOpts.locale) : undefined,
      };

      if (diffOpts.output) {
        const outPath = writeDiffReport(
          result,
          path.resolve(diffOpts.output),
          diffOpts.format ? format : undefined,
          opts,
        );
        console.log(chalk.cyan(`\n[pixelcheck] Diff written to:\n  ${outPath}\n`));
        return;
      }

      // No --output → render to stdout. text format keeps the legacy
      // colored-terminal layout via chalk; the other formats are
      // emitted as plain UTF-8 (downstream consumers redirect or pipe).
      switch (format) {
        case "markdown":
          process.stdout.write(renderDiffMarkdown(result, opts) + "\n");
          break;
        case "html":
          process.stdout.write(renderDiffHtml(result, opts) + "\n");
          break;
        case "json":
          process.stdout.write(renderDiffJson(result) + "\n");
          break;
        case "text":
        default: {
          // Legacy chalk-coloured terminal layout — preserved bit-for-bit
          // so users who pipe `pixelcheck diff | less -R` see the same output.
          console.log(chalk.cyan(`\n[pixelcheck] Diff: ${runA} → ${runB}\n`));
          const delta = (v: number, unit: string, invert = false) => {
            const sign = v > 0 ? "+" : "";
            const color =
              v === 0
                ? chalk.gray
                : (invert ? v < 0 : v > 0)
                  ? chalk.green
                  : chalk.red;
            return color(`${sign}${v}${unit}`);
          };
          // A run with no scored unit has no score to compare.
          const scoreA = isRunScored(result.runA) ? result.runA.overallScore.toFixed(1) : NOT_SCORED_TEXT;
          const scoreB = isRunScored(result.runB) ? result.runB.overallScore.toFixed(1) : NOT_SCORED_TEXT;
          const bothScored = isRunScored(result.runA) && isRunScored(result.runB);
          console.log(
            `  Overall Score: ${scoreA} → ${scoreB}${bothScored ? ` (${delta(result.scoreDelta, "")})` : ""}`,
          );
          console.log(
            `  Issues:        ${result.runA.totalIssues} → ${result.runB.totalIssues} (${delta(result.issuesDelta, "", true)})`,
          );
          console.log(
            `  Cost:          $${result.runA.totalCostUsd.toFixed(3)} → $${result.runB.totalCostUsd.toFixed(3)} (${delta(result.costDelta, "", true)})`,
          );
          console.log(
            `  Duration:      ${(result.runA.durationMs / 1000).toFixed(0)}s → ${(result.runB.durationMs / 1000).toFixed(0)}s`,
          );
          if (Object.keys(result.dimensionDeltas).length > 0) {
            console.log(chalk.gray("\n  Dimension deltas:"));
            for (const [dim, d] of Object.entries(result.dimensionDeltas)) {
              console.log(`    ${dim}: ${delta(d, "")}`);
            }
          }
          if (result.newIssues.length > 0) {
            console.log(chalk.red(`\n  New issues (${result.newIssues.length}):`));
            for (const i of result.newIssues.slice(0, 10)) {
              console.log(
                chalk.red(`    [${i.severity}] ${i.description.slice(0, 100)}`),
              );
            }
          }
          if (result.resolvedIssues.length > 0) {
            console.log(
              chalk.green(`\n  Resolved issues (${result.resolvedIssues.length}):`),
            );
            for (const i of result.resolvedIssues.slice(0, 10)) {
              console.log(
                chalk.green(`    [${i.severity}] ${i.description.slice(0, 100)}`),
              );
            }
          }
          console.log("");
        }
      }
    }),
  );

/**
 * Scaffold a project audit directory with config.yaml + a starter scenario.
 * Used by both the non-interactive `pixelcheck init <dir>` (CI / scripted)
 * and the interactive wizard `pixelcheck init` (no args).
 */
function scaffoldProject(args: {
  projectDir: string;
  projectName: string;
  baseUrl: string;
}): void {
  const { projectDir, projectName, baseUrl } = args;

    fs.mkdirSync(path.join(projectDir, "scenarios"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "config.yaml"),
      [
        `project_name: ${projectName}`,
        `base_url: ${baseUrl}`,
        "",
        "default_concurrency: 3",
        "default_timeout_ms: 30000",
        "",
        "# Models, used only with an API key: the defaults of the installed version,",
        "# unless you name others here.",
        "# models:",
        `#   critic: ${DEFAULT_MODELS.critic}`,
        "",
        "budget_usd: 3.0",
        "",
        "redact_patterns:",
        "  - sk-ant-",
        "  - pk_test_",
        "  - pk_live_",
        "",
        "# A message to Slack or Telegram after each run: set SLACK_WEBHOOK, or",
        "# TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID, in the environment or in .env.",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(projectDir, "scenarios", "00-smoke.yaml"),
      [
        `id: "00-smoke"`,
        `name: "Smoke Test"`,
        `priority: P0`,
        `goal: "Verify the site loads and key elements are visible"`,
        "",
        "applies_to:",
        "  personas:",
        "    - us-english-free-mobile",
        "",
        "scoring_dimensions:",
        "  - completion",
        "  - visual_polish",
        "",
        "steps:",
        `  - id: visit-home`,
        `    type: visit`,
        `    url: "${baseUrl}"`,
        `  - id: capture-homepage`,
        `    type: screenshot`,
        `    label: homepage`,
        `  - id: assert-homepage-loads`,
        `    type: assert_visual`,
        `    instruction: "The homepage loads fully with no visible errors, broken images, or layout issues"`,
        "",
      ].join("\n"),
    );

    console.log(chalk.green(`\n[pixelcheck] Project initialized: ${projectDir}`));
    console.log(chalk.gray(`  config.yaml — edit base_url, project_name, budget`));
    console.log(chalk.gray(`  scenarios/00-smoke.yaml — starter smoke test`));
    console.log(chalk.gray(`\nRun: pixelcheck run --project ${projectDir}`));
    const bundledCount = countYamlFiles(resolveBundledPersonas());
    if (bundledCount > 0) {
      console.log(chalk.gray(`Built-in personas (${bundledCount}) will be used automatically.`));
      console.log(chalk.gray(`To customize personas, create a personas/ dir inside the project.`));
    } else {
      console.log(chalk.yellow(`No bundled personas found. Create a personas/ dir inside the project.`));
    }
}

program
  .command("init [dir]")
  .description(
    "Initialize a new audit project. With <dir>: non-interactive scaffold (CI-friendly). Without: interactive wizard.",
  )
  .option("--name <name>", "Project name (non-interactive only)")
  .option("--url <url>", "Base URL of the project (non-interactive only)")
  .action(
    async (
      dir: string | undefined,
      initOpts: { name?: string; url?: string },
    ) => {
      // Non-interactive path — backward-compat with v0.3 `init <dir>`
      if (dir) {
        const projectDir = path.resolve(dir);
        const projectName = initOpts.name || path.basename(projectDir);
        const baseUrl = initOpts.url || "https://example.com";
        scaffoldProject({ projectDir, projectName, baseUrl });
        return;
      }

      // Interactive path — readline wizard prompts user, then
      // calls scaffoldProject with the answers.
      const answers = await runInitInteractive({ startDir: process.cwd() });
      scaffoldProject({
        projectDir: answers.projectDir,
        projectName: answers.projectName,
        baseUrl: answers.baseUrl,
      });

      if (answers.createSampleScenario) {
        const written = writeSampleScenario(
          answers.projectDir,
          answers.baseUrl,
        );
        if (written) {
          console.log(chalk.gray(`  scenarios/homepage-smoke.yaml — sample`));
        }
      }

      if (answers.runDoctorAfter) {
        console.log("");
        console.log(chalk.cyan("[pixelcheck] Running doctor checks..."));
        const report = await runDoctor({ projectDir: answers.projectDir });
        for (const line of renderDoctorReport(report)) {
          console.log(line);
        }
        if (report.exitCode !== 0) {
          console.log("");
          console.log(
            chalk.yellow(
              "Some doctor checks failed. Address them before running an audit.",
            ),
          );
        }
      }
    },
  );

// ── doctor command: diagnose environment for run-readiness ──────────

program
  .command("doctor")
  .description(
    "Check what PixelCheck needs, in two parts: the MCP page tools (no API key) and audits and model calls. " +
      "Exits 0 if ready, 1 if any check fails; with --for mcp, only the MCP part decides.",
  )
  .option("--verbose", "Show diagnostic details (env values via redaction)")
  .option(
    "--skip-network",
    "Skip the network checks (whether the Anthropic API accepts the key, or is reachable)",
  )
  .option(
    "--skip-browser",
    "Skip the browser checks: the binaries, a real browser launch, and the MCP server handshake",
  )
  .option(
    "--fix",
    "Self-heal a missing headless-shell binary by downloading it directly",
  )
  .option("--for <use>", "What to decide the exit code by: all (default) or mcp", "all")
  .action(
    async (doctorOpts: {
      verbose?: boolean;
      skipNetwork?: boolean;
      skipBrowser?: boolean;
      fix?: boolean;
      for: string;
    }) => {
      if (doctorOpts.for !== "all" && doctorOpts.for !== "mcp") {
        console.error(`--for takes "all" or "mcp", not "${doctorOpts.for}".`);
        process.exit(2);
      }
      const report = await runDoctor({
        verbose: doctorOpts.verbose,
        skipNetwork: doctorOpts.skipNetwork,
        skipBrowser: doctorOpts.skipBrowser,
        fix: doctorOpts.fix,
        launchBrowser: true,
        mcpHandshake: true,
        verifyKey: true,
        onFixProgress: (line) => console.log(chalk.gray(`  ${line}`)),
      });
      for (const line of renderDoctorReport(report, {
        verbose: doctorOpts.verbose,
      })) {
        console.log(line);
      }
      process.exit(exitCodeFor(report.checks, doctorOpts.for));
    },
  );

// ── test command: the project's own Playwright tests ────────────────

program
  .command("test")
  .description(
    "Run this project's Playwright tests, with the project's own @playwright/test or, without one, PixelCheck's. " +
      "Results go to reports/tests. Exits 0 if all pass, 1 if a test fails, 2 if no test could be run.",
  )
  .argument("[files...]", "Test files or folders to run, such as tests/e2e/login.spec.ts, or tests/e2e/login.spec.ts:12 for one test (default: all)")
  .option("--init", "Write a configuration and an example test, then stop")
  .option("--grep <pattern>", "Run only tests whose title matches this regular expression")
  .option("--browser <name>", "Run in chromium, firefox or webkit (default: chromium, or what the project's configuration says)")
  .option("--workers <n>", "How many tests run at once (default: the project's setting, or half the processor cores, at most 4)")
  .option("--retries <n>", "Run a failed test again up to this often")
  .option("--time-limit <minutes>", "Stop the whole run after this long: 10 by default, at most 30")
  .option("--update-baselines", "Accept what the pages look like now as the new baseline images")
  .action(async (files: string[], testOpts: TestCommandOptions) => {
    process.exit(await testCommand(files, testOpts, { out: console.log, err: console.error }));
  });

// ── open, see, click, ...: one step at a time, in a browser that stays open ──

addStepCommands(program, terminalIo());

// ── record command: a test out of what a person does ────────────────

program
  .command("record")
  .description(
    "Open Playwright's recorder on a page, and save what you do there as a Playwright test of this project. " +
      "What you type is not saved: the test reads it from environment variables. Needs `pixelcheck install --headed`.",
  )
  .argument("<url>", "The page to begin at, such as http://localhost:3000/login")
  .requiredOption("--output <file>", "The test to write, in this project, such as tests/e2e/login.spec.ts")
  .option("--keep-values", "Save what is typed into ordinary fields, such as an email address or a city, in the test. Passwords, codes, card numbers and tokens are never saved")
  .option("--overwrite", "Replace the file when it is there")
  .action(async (url: string, recordOpts: RecordCommandOptions) => {
    process.exit(await recordCommand(url, recordOpts, { out: console.log, err: console.error }));
  });

// ── secret command: passwords that stay in the system's own store ───

const secretIo = () => ({ out: console.log, err: console.error, prompt: terminalPrompt() });

const secret = program
  .command("secret")
  .description(
    "Passwords PixelCheck may type into the sign-in pages of one site each. They stay in the password store of this system " +
      "(macOS keychain, Windows Credential Manager, Secret Service on Linux) or in 1Password. PixelCheck shows them to no AI.",
  );

secret
  .command("add")
  .description("Add a password. It is asked for here and not shown while you type")
  .argument("<name>", "What to call it, such as shop-test")
  .requiredOption("--site <address>", "The site it is for, such as https://test.example.com. It is typed nowhere else")
  .option("--keychain <file>", "macOS: keep it in this keychain file in place of your own keychain")
  .option("--op <reference>", "Use a login that is in 1Password, such as op://Private/Shop, in place of asking for the password. Needs 1Password's program op")
  .option("--replace", "Put it in the place of the secret of this name")
  .action(async (name: string, addOpts: SecretAddOptions) => {
    process.exit(await secretAddCommand(name, addOpts, secretIo()));
  });

secret
  .command("list")
  .description("Show the names and sites, never a password")
  .action(async () => {
    process.exit(await secretListCommand(secretIo()));
  });

secret
  .command("remove")
  .description("Delete a password from the store, and its name here. An item in 1Password stays there")
  .argument("<name>", "Its name")
  .action(async (name: string) => {
    process.exit(await secretRemoveCommand(name, secretIo()));
  });

// ── install command: download the browser binary pixelcheck needs ───

program
  .command("install")
  .description(
    "Download what pixelcheck needs: Chrome Headless Shell, and Playwright's ffmpeg for audit video. " +
      "Usually automatic via postinstall; run this if either is missing, or if the browser cannot be run.",
  )
  .argument(
    "[component]",
    `Install only this: ${INSTALL_COMPONENTS.join(", ")}. agent is the optional natural-language component ` +
      "(Stagehand, about 125 MB); it goes into PixelCheck's own folder, and your project is not changed",
  )
  .option(
    "--headed",
    "Also install full Chromium (only needed for `--headed` runs and `pixelcheck record`)",
  )
  .option("--all", "Install every browser (both kinds of Chromium, and Firefox and WebKit for `browser` in see and act) and ffmpeg")
  .action(async (component: string | undefined, installOpts: { headed?: boolean; all?: boolean }) => {
    const progress = (line: string) => console.log(chalk.gray(`  ${line}`));
    if (component !== undefined) {
      const option = installOpts.all ? "--all" : installOpts.headed ? "--headed" : undefined;
      const r = option
        ? { ok: false, exitCode: 2, message: `Name a component or pass ${option}, not both. \`pixelcheck install chromium\` installs full Chromium alone.` }
        : await installComponent(component, { onProgress: progress });
      if (r.ok) console.log(chalk.green(`[OK] ${r.message}`));
      else console.error(chalk.red(`[FAIL] ${r.message}`));
      process.exit(r.exitCode);
    }
    let failed = false;
    if (installOpts.all) {
      const onResult = ({ ok, message }: ComponentInstall): void => {
        failed ||= !ok;
        console.log(ok ? chalk.green(`[OK] ${message}`) : chalk.red(`[FAIL] ${message}`));
      };
      await installAll({ onProgress: progress, onResult });
      finishInstall(failed);
      return;
    }

    if (!resolveHeadlessShell()?.present) {
      console.log("Installing Chrome Headless Shell ...");
    }
    // An executable that is there but cannot be run (an install that
    // stopped part-way) is installed again; one that starts is left alone.
    const heal = await ensureHeadlessShell({ onProgress: progress, repair: true });
    if (heal.status === "already-present") {
      console.log(
        chalk.green("[OK] Chrome Headless Shell already installed."),
      );
    } else if (heal.status === "installed") {
      console.log(chalk.green(`[OK] ${heal.message}`));
    } else {
      console.log(chalk.red(`[FAIL] ${heal.message}`));
      failed = true;
    }

    // Audits record video, which needs Playwright's ffmpeg. Without it they
    // still run, without video.
    const ffmpeg = await ensureFfmpeg({ onProgress: progress });
    if (ffmpeg.status === "already-present") {
      console.log(chalk.green("[OK] ffmpeg (audit video) already installed."));
    } else if (ffmpeg.status === "installed") {
      console.log(chalk.green(`[OK] ${ffmpeg.message}`));
    } else if (ffmpeg.status === "unsupported") {
      console.log(chalk.yellow(`[WARN] ${ffmpeg.message}`));
    } else {
      console.log(chalk.red(`[FAIL] ${ffmpeg.message}`));
      failed = true;
    }

    if (installOpts.headed) {
      const r = installFullChromium({ onProgress: progress });
      if (r.status === "installed") {
        console.log(chalk.green(`[OK] ${r.message}`));
      } else {
        console.log(chalk.red(`[FAIL] ${r.message}`));
        failed = true;
      }
    }

    finishInstall(failed);
  });

/** The last lines of `install`, and its exit code when something is missing. */
function finishInstall(failed: boolean): void {
  console.log("");
  if (failed) {
    console.log(
      chalk.yellow(
        "Some installs failed. Re-run `pixelcheck install`, or see " +
          "docs/INSTALLATION.md for offline / proxy setups.",
      ),
    );
    process.exit(1);
  }
  console.log("Run `pixelcheck doctor` to verify your environment.");
}

// ── explain command: explain audit issues ───────────────────────────

program
  .command("explain <query>")
  .description(
    "Explain an audit issue. <query> is an issue index (0-based) or a dimension name (e.g. localization, accessibility).",
  )
  .option("--json", "Output machine-readable JSON")
  .option("--locale <locale>", "Report language (en, zh-CN, ja, es, de)")
  .option("--report <path>", "Path to a specific audit.json file")
  .action(
    (
      query: string,
      explainOpts: {
        json?: boolean;
        locale?: string;
        report?: string;
      },
    ) => {
      const locale = normaliseLocale(explainOpts.locale);

      // Resolve the audit report
      let reportPath = explainOpts.report;
      if (!reportPath) {
        reportPath = findLatestReport() ?? undefined;
        if (!reportPath) {
          safeError(
            chalk.red(
              "[pixelcheck] No audit report found. Run `pixelcheck run` first, or specify --report <path>.",
            ),
          );
          process.exit(1);
        }
      }

      if (!fs.existsSync(reportPath)) {
        safeError(
          chalk.red(`[pixelcheck] Report not found: ${reportPath}`),
        );
        process.exit(1);
      }

      let audit;
      try {
        audit = loadAuditReport(reportPath);
      } catch (err) {
        safeError(
          chalk.red(
            `[pixelcheck] Failed to parse report: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        process.exit(1);
      }

      const result = runExplain(query, audit);

      if (explainOpts.json) {
        console.log(renderExplainJson(result));
      } else {
        for (const line of renderExplainText(result, locale)) {
          console.log(line);
        }
      }
    },
  );

// ── explore command: ad-hoc autonomous exploration ──────────────────

program
  .command("explore")
  .description("Ad-hoc autonomous exploration without a YAML scenario")
  .requiredOption("--url <url>", "Starting URL")
  .requiredOption("--goal <goal>", "What the agent should achieve")
  .option("--persona <id>", "Persona id", "us-english-free-mobile")
  .option("--criteria <criteria...>", "Success criteria descriptions")
  .option("--budget <usd>", "Max USD budget", parseFloatOpt)
  .option("--observe", "Start live observer dashboard", false)
  .option("--observe-port <port>", "Observer dashboard port", parseIntOpt)
  .option("--headed", "Visible browser", false)
  .option("-o, --out <dir>", "Output base dir", "reports")
  .option("--guard", GUARD_HELP)
  .option("--no-guard", NO_GUARD_HELP)
  .action(async (exploreOpts: {
    url: string;
    goal: string;
    persona: string;
    criteria?: string[];
    budget?: number;
    observe: boolean;
    observePort?: number;
    headed: boolean;
    out: string;
    guard?: boolean;
  }) => {
    try {
      // Build an in-memory autonomous scenario
      const scenario = {
        id: "explore-adhoc",
        name: "Ad-hoc Exploration",
        priority: "P0" as const,
        goal: exploreOpts.goal,
        mode: "autonomous" as const,
        start_url: exploreOpts.url,
        applies_to: { personas: [exploreOpts.persona] },
        scoring_dimensions: ["completion" as const, "visual_polish" as const],
        success_criteria: (exploreOpts.criteria ?? ["Page loads successfully"]).map(
          (desc, i) => ({
            id: `criterion-${i}`,
            description: desc,
            verification: "visual" as const,
          }),
        ),
        persistent_storage: false,
      };

      const personas = loadPersonas(resolvePersonasPath("personas"));
      // Parse through the schema so defaulted fields (cost_mode, navigator_economy…)
      // are populated. This future-proofs the `explore` command against new fields.
      const { ProjectConfigSchema } = await import("./core/types.js");
      const config = ProjectConfigSchema.parse({
        project_name: "explore",
        base_url: exploreOpts.url,
        default_concurrency: 1,
        default_timeout_ms: 30_000,
        budget_usd: exploreOpts.budget ?? 2.0,
      });

      validateEnv(["ANTHROPIC_API_KEY"]);

      // Validate the in-memory scenario through Zod
      const validated = ScenarioSchema.safeParse(scenario);
      if (!validated.success) {
        throw new Error(
          `Invalid explore scenario:\n${validated.error.issues.map((e) => `  - ${e.path.join(".")}: ${e.message}`).join("\n")}`,
        );
      }
      const validScenario = validated.data;

      const { audit, warnings } = await runAudit({
        config,
        personas,
        scenarios: [validScenario],
        matrix: [{ scenario: validScenario, personaId: exploreOpts.persona }],
        outputRoot: path.resolve(exploreOpts.out),
        headless: !exploreOpts.headed,
        tag: "explore",
        observe: exploreOpts.observe,
        observerPort: exploreOpts.observePort,
        netGuard: guardMode(exploreOpts.guard),
      });

      // Write the full report set (JSON + HTML + SPA + markdown) just like
      // the `run` command does. Without this, `explore` users got browser
      // artifacts but no machine-readable report or rich explorer.
      const reportsDir = path.resolve(exploreOpts.out);
      const runDir = path.join(reportsDir, audit.run_id);

      // Persist to the history DB too — without this an `explore` run never
      // entered history, so trends/diff were silently empty for the
      // documented quick-start workflow.
      try {
        saveAuditToHistory(audit, reportsDir);
        console.log(chalk.gray("  [history] Saved to history.db"));
      } catch (histErr) {
        console.warn(
          chalk.yellow(
            `  [history] Failed to save: ${histErr instanceof Error ? histErr.message : String(histErr)}`,
          ),
        );
      }

      try {
        writeJsonReport(audit, runDir);
        writeHtmlReport(audit, runDir, undefined, { warnings });
        writeSpaReport(audit, runDir, { warnings });
        writeMarkdownSummary(audit, runDir);
      } catch (reportErr) {
        console.warn(chalk.yellow(
          `  [reports] failed to write: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
        ));
      }

      console.log(chalk.cyan("\n[explore] Complete"));
      const exploredUnit = audit.results[0];
      console.log(
        `  Score: ${!exploredUnit ? "N/A" : isUnitScored(exploredUnit) ? exploredUnit.overall_score.toFixed(1) : NOT_SCORED_TEXT}`,
      );
      console.log(`  Cost: $${audit.summary.total_cost_usd.toFixed(3)}`);
      reportEnvironmentFailures(audit);
      for (const w of warnings) console.warn(chalk.yellow(`  [WARNING] ${w}`));
      printNetworkGuard(audit.network_guard);

      if (audit.results[0]?.agent_summary) {
        const as = audit.results[0].agent_summary;
        console.log(`  Actions: ${as.total_actions}, Plans: ${as.plan_count}`);
        console.log(`  Criteria met: ${as.criteria_met.join(", ") || "none"}`);
        console.log(`  Convergence: ${as.convergence_reason}`);
      }
      console.log(`  Reports: ${runDir}`);
      if (guardRefusedSomething(audit.network_guard)) process.exitCode = 1;
    } catch (err) {
      safeError(chalk.red("[FATAL]"), err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// ── replay command: replay past sessions ───────────────────────────

program
  .command("replay <run-dir>")
  .description("Replay a past agent session in the observer dashboard")
  .option("--port <port>", "Dashboard port", parseIntOpt)
  .action(async (runDir: string, replayOpts: { port?: number }) => {
    const { loadEventsFromNdjson } = await import("./observer/session-store.js");
    const { ObserverServer } = await import("./observer/server.js");
    const { AgentEventBus } = await import("./agent/events.js");
    const { SessionStore } = await import("./observer/session-store.js");

    const resolvedDir = path.resolve(runDir);
    const eventsFile = path.join(resolvedDir, "events.ndjson");

    if (!fs.existsSync(eventsFile)) {
      console.error(chalk.red(`No events.ndjson found in ${resolvedDir}`));
      process.exit(1);
    }

    const events = loadEventsFromNdjson(eventsFile);
    if (events.length === 0) {
      console.log(chalk.yellow(`[replay] No events found in ${eventsFile}`));
      process.exit(0);
    }
    console.log(chalk.cyan(`[replay] Loaded ${events.length} events from ${eventsFile}`));

    const bus = new AgentEventBus("replay");
    const store = new SessionStore("replay");
    store.attach(bus);

    const server = new ObserverServer({
      port: replayOpts.port ?? 3847,
      eventBus: bus,
      sessionStore: store,
    });

    await server.start();
    // Print the URL, with the token in it. Replay used to print nothing at
    // all, so the dashboard it had just started was unreachable unless the
    // port was guessed — and a page opened without the token cannot connect.
    console.log(
      chalk.cyan(`  Dashboard: ${server.url}`),
    );
    console.log(chalk.gray("  Replaying events... (Ctrl+C to stop)"));

    // Replay events with relative timing between consecutive events
    let prevTimestamp = new Date(events[0].timestamp).getTime();
    for (const event of events) {
      const eventTime = new Date(event.timestamp).getTime();
      const delay = Math.min(Math.max(0, eventTime - prevTimestamp), 500);
      prevTimestamp = eventTime;
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
      store.recordEvent(event);
      bus.emit(event.type, event);
      bus.emit("*", event);
    }

    console.log(chalk.green("[replay] Complete. Dashboard still serving. Ctrl+C to stop."));
    // Keep process alive
    await new Promise(() => {});
  });

// ─────────────────────────────────────────────────────────────
// `benchmark` command — run WebArena-compatible task sets
// ─────────────────────────────────────────────────────────────

program
  .command("benchmark")
  .description("Run a benchmark task set through the autonomous agent and emit pass@1 metrics")
  .requiredOption("--tasks <path>", "Task file, directory, or .jsonl")
  .option("-p, --personas <dir>", "Personas directory", "personas")
  .option("-o, --out <dir>", "Output directory", "reports/benchmarks")
  .option("--tag <tag>", "Benchmark run label", "benchmark")
  .option("--cost-mode <mode>", "max|balanced|economy", "balanced")
  .option("--per-task-budget <usd>", "Per-task budget cap", parseFloatOpt)
  .option("--total-budget <usd>", "Total run budget cap", parseFloatOpt)
  .option("--limit <n>", "Cap number of tasks", parseIntOpt)
  .option("--tags <csv>", "Filter by tag(s) (comma-separated)")
  .option(
    "--difficulties <csv>",
    "Filter by difficulty (easy,medium,hard — comma-separated)",
  )
  .option("--guard", GUARD_HELP)
  .option("--no-guard", NO_GUARD_HELP)
  .action(async (opts: BenchmarkCliOpts) => {
    const { loadTasks } = await import("./benchmark/loader.js");
    const { runBenchmark } = await import("./benchmark/runner.js");
    const { ProjectConfigSchema } = await import("./core/types.js");

    const difficulties = opts.difficulties
      ? (opts.difficulties.split(",").map((s) => s.trim()) as Array<"easy" | "medium" | "hard">)
      : undefined;
    const tagsFilter = opts.tags ? opts.tags.split(",").map((s) => s.trim()) : undefined;

    const tasks = loadTasks(opts.tasks, {
      difficulties,
      tags: tagsFilter,
      limit: opts.limit,
    });
    if (tasks.length === 0) {
      console.error(chalk.red("No benchmark tasks matched filters."));
      process.exit(1);
    }

    const personas = await loadPersonas(resolvePersonasPath(opts.personas));
    const config = ProjectConfigSchema.parse({
      project_name: "benchmark",
      base_url: tasks[0]!.start_url,
      default_concurrency: 1,
      default_timeout_ms: 30_000,
      budget_usd: opts.totalBudget ?? 20,
      cost_mode: opts.costMode,
    });

    validateEnv(["ANTHROPIC_API_KEY"]);

    const outDir = path.join(path.resolve(opts.out), `${opts.tag}_${Date.now()}`);
    console.log(chalk.cyan(`\n[benchmark] ${tasks.length} tasks | cost_mode=${opts.costMode} | out=${outDir}`));

    // The execute() hook wires each task into the autonomous agent loop.
    // Implementation lives in a separate module so the runner stays pure/unit-testable.
    const { executeBenchmarkTask, taskToScenario } = await import("./benchmark/executor.js");
    try {
      await requireAgentFor(tasks.map(taskToScenario));
    } catch (err) {
      safeError(chalk.red("[FATAL]"), err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const report = await runBenchmark({
      tasks,
      config,
      netGuard: guardMode(opts.guard),
      personas,
      perTaskBudget: opts.perTaskBudget,
      totalBudget: opts.totalBudget,
      outputDir: outDir,
      tag: opts.tag,
      execute: executeBenchmarkTask,
      onTaskComplete: (r) => {
        const marker = r.passed ? chalk.green("[OK]") : chalk.red("[FAIL]");
        console.log(
          `  ${marker} ${r.task_id}  $${r.cost_usd.toFixed(3)}  ${r.duration_ms}ms  ${r.convergence_reason}` +
            (r.error ? `: ${r.error.split("\n")[0]}` : ""),
        );
      },
    });

    console.log(chalk.cyan("\n[benchmark] Complete"));
    console.log(`  pass@1:     ${(report.pass_at_1 * 100).toFixed(1)}%  (${report.passed}/${report.total_tasks})`);
    console.log(`  total cost: $${report.total_cost_usd.toFixed(2)}`);
    console.log(`  avg cost:   $${report.avg_cost_usd.toFixed(3)}/task`);
    console.log(`  p50 / p95:  ${report.p50_duration_ms}ms / ${report.p95_duration_ms}ms`);
    printReport("  report:     ", path.join(outDir, "benchmark"), report.warnings);
    printNetworkGuard(report.network_guard);
    if (guardRefusedSomething(report.network_guard)) process.exitCode = 1;
  });

// ─────────────────────────────────────────────────────────────
// `calibrate` command — run critic against labeled fixtures + gate
// ─────────────────────────────────────────────────────────────

program
  .command("calibrate")
  .description("Run critic calibration against labeled screenshot fixtures; fails if the gate regresses.")
  .option(
    "--fixtures <dir>",
    "Calibration fixtures directory",
    "tests/fixtures/critic-calibration",
  )
  .option("--model <id>", `Critic model override (default: ${DEFAULT_MODELS.critic})`, DEFAULT_MODELS.critic)
  .option("--tag <tag>", "Run label", "calibrate")
  .option("--out <dir>", "Output directory", "reports/calibration")
  .option("--min-agreement <n>", "Minimum mean agreement (0..1)", parseFloatOpt)
  .option("--max-distance <n>", "Maximum mean max distance (0..10)", parseFloatOpt)
  .option("--min-fully-aligned <n>", "Minimum fully-aligned rate (0..1)", parseFloatOpt)
  .action(async (opts: CalibrateCliOpts) => {
    const { runCalibration, scoreReport } = await import("./calibration/runner.js");
    validateEnv(["ANTHROPIC_API_KEY"]);

    const outDir = path.join(path.resolve(opts.out), `${opts.tag}_${Date.now()}`);
    console.log(chalk.cyan(`\n[calibrate] fixtures=${opts.fixtures} model=${opts.model}`));

    const report = await runCalibration({
      fixturesDir: path.resolve(opts.fixtures),
      model: opts.model,
      tag: opts.tag,
      outputDir: outDir,
      onSampleComplete: (s) => {
        const marker =
          s.agreement_rate === 1 && s.issue_check.passed
            ? chalk.green("[OK]")
            : chalk.yellow("[WARN]");
        console.log(
          `  ${marker} ${s.sample_id}  agreement=${(s.agreement_rate * 100).toFixed(0)}%  max_dist=${s.max_distance.toFixed(1)}  $${s.cost_usd.toFixed(3)}`,
        );
      },
    });

    const gate = scoreReport(report, {
      min_mean_agreement: opts.minAgreement,
      max_mean_max_distance: opts.maxDistance,
      min_fully_aligned_rate: opts.minFullyAligned,
    });

    console.log(chalk.cyan("\n[calibrate] Complete"));
    console.log(`  mean agreement:      ${(gate.computed.mean_agreement * 100).toFixed(1)}%`);
    console.log(`  mean max distance:   ${gate.computed.mean_max_distance.toFixed(2)}`);
    console.log(`  fully aligned rate:  ${(gate.computed.fully_aligned_rate * 100).toFixed(1)}%`);
    console.log(`  total cost:          $${report.total_cost_usd.toFixed(3)}`);
    printReport("  report:              ", path.join(outDir, "calibration"), report.warnings);

    if (!gate.passed) {
      console.log(chalk.red("\n[GATE FAILED]"));
      for (const v of gate.violations) console.log(chalk.red(`  - ${v}`));
      process.exit(1);
    }
    console.log(chalk.green("\n[GATE PASSED]"));
  });

// ─────────────────────────────────────────────────────────────
// `persona` command — generate persona YAML from market data
// ─────────────────────────────────────────────────────────────

const personaCmd = program.command("persona").description("Persona generator utilities");

personaCmd
  .command("generate")
  .description("Generate a persona YAML from country + device market data")
  .requiredOption("--country <code>", "ISO 3166-1 alpha-2 code (e.g. US, BR, IN)")
  .option("--device <class>", "desktop | tablet | mobile (defaults to market modal)")
  .option("--tier <tier>", "free | pro | max | power (defaults to typical for country)")
  .option("--id <id>", "Override persona id")
  .option("--out <dir>", "Write YAML to this dir (default: stdout)")
  .action(async (opts: PersonaGenCliOpts) => {
    const { writePersonaYaml, generatePersona } = await import("./persona-gen/generate.js");
    try {
      if (opts.out) {
        const pth = writePersonaYaml(
          {
            country: opts.country,
            device: opts.device as "desktop" | "tablet" | "mobile" | undefined,
            payment_tier: opts.tier as "free" | "pro" | "max" | "power" | undefined,
            id: opts.id,
          },
          path.resolve(opts.out),
        );
        console.log(chalk.cyan(`[persona] wrote ${pth}`));
      } else {
        const result = generatePersona({
          country: opts.country,
          device: opts.device as "desktop" | "tablet" | "mobile" | undefined,
          payment_tier: opts.tier as "free" | "pro" | "max" | "power" | undefined,
          id: opts.id,
        });
        process.stdout.write("# " + result.note + "\n" + result.yaml);
      }
    } catch (err) {
      safeError(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  });

personaCmd
  .command("list-countries")
  .description("Print the list of countries with market data available")
  .action(async () => {
    const { availableCountries } = await import("./persona-gen/generate.js");
    for (const c of availableCountries()) {
      console.log(`  ${c.code}  ${c.name}`);
    }
  });

// ── prune command: artifact retention cleanup ───────────────────────

program
  .command("prune")
  .description(
    "Delete what see / act / extract / judge / compare / diagnose kept, requests to judge, audits by the calling AI and long calls (jobs), once older than each kind's retention window (default 30 days, configurable via AUDIT_<KIND>_RETENTION_DAYS env vars; set to 0 to disable). Only directories PixelCheck made are deleted; anything else in the folder is left alone.",
  )
  .action(async () => {
    const { pruneAllArtifacts, renderPruneReport } = await import(
      "./core/artifacts-prune.js"
    );
    const result = pruneAllArtifacts({ skipStamp: true });
    console.log("Prune summary:");
    for (const line of renderPruneReport(result)) {
      console.log(line);
    }
    const hasErrors = result.entries.some((e) => e.errors.length > 0);
    process.exit(hasErrors ? 1 : 0);
  });

// ── completions command: shell tab-completion scripts ────────────────

program
  .command("completions <shell>")
  .description(
    "Generate shell completion scripts. Supported shells: bash, zsh, fish.",
  )
  .action((shell: string) => {
    const lower = shell.toLowerCase();
    if (!(SUPPORTED_SHELLS as readonly string[]).includes(lower)) {
      console.error(
        `Unknown shell: "${shell}". Supported shells: ${SUPPORTED_SHELLS.join(", ")}`,
      );
      console.error("");
      console.error("Usage:");
      console.error(
        "  pixelcheck completions bash > ~/.bash_completion.d/pixelcheck",
      );
      console.error(
        "  pixelcheck completions zsh  > ~/.zfunc/_pixelcheck",
      );
      console.error(
        "  pixelcheck completions fish > ~/.config/fish/completions/pixelcheck.fish",
      );
      process.exit(1);
    }
    process.stdout.write(generateCompletion(lower as Shell, program));
  });

// Earlier versions left the data directory readable by other users.
// Best effort: a failure here must not stop the command.
try {
  securePixelcheckHome();
} catch {
  // ignore
}

program.parse();

interface RunOpts {
  project?: string;
  config: string;
  personas: string;
  scenarios: string;
  out: string;
  scenario: string[];
  persona: string[];
  concurrency?: number;
  budget?: number;
  headed: boolean;
  tag: string;
  baseline: string | false;
  trace: boolean;
  observe: boolean;
  observePort?: number;
  mode?: string;
  dryRun: boolean;
  preflight: boolean;
  minScore?: number;
  ciFormat?: string;
  pdf: boolean;
  locale?: string;
  /** bypass first-run consent prompt (also AUDIT_AUTO_CONSENT=1 env). */
  autoConsent: boolean;
  /**
   * Commander's `--no-redact-inputs` flag becomes opts.redactInputs=false;
   * default (when flag not passed) is redactInputs=true (intentional).
   */
  redactInputs: boolean;
  /** `--guard` / `--no-guard`; undefined when neither was given. */
  guard?: boolean;
  allowCustomHandlers: boolean;
}

async function runCommand(opts: RunOpts): Promise<void> {
  // Surface --no-redact-inputs as an env var so deeply-nested handlers
  // (recorder.screenshot / recorder.screenshotSegments) can read it without
  // threading it through every signature. Default is ON; setting "0"
  // explicitly disables.
  if (opts.redactInputs === false) {
    process.env.AUDIT_REDACT_INPUTS = "0";
  }

  // --project shorthand: resolve config/scenarios/personas from project dir
  if (opts.project) {
    const projectDir = path.resolve(opts.project);
    if (!fs.existsSync(projectDir)) {
      throw new Error(`Project directory not found: ${projectDir}`);
    }
    const projectConfig = path.join(projectDir, "config.yaml");
    if (!fs.existsSync(projectConfig)) {
      throw new Error(
        `No config.yaml in project directory: ${projectDir}\nRun "pixelcheck init <dir>" to create a project template.`,
      );
    }
    opts.config = projectConfig;
    opts.scenarios = path.join(projectDir, "scenarios");
    // Use project personas if they exist, otherwise fall back to built-in
    // shared personas bundled with the package (v1.0.0 shipped no
    // personas at all and `pixelcheck run` would crash with "Personas
    // directory not found" for every fresh install — see ADR-034).
    const projectPersonas = path.join(projectDir, "personas");
    if (fs.existsSync(projectPersonas)) {
      opts.personas = projectPersonas;
    } else {
      const bundledPersonas = resolveBundledPersonas();
      if (bundledPersonas) {
        opts.personas = bundledPersonas;
      }
    }
  }

  // Load config + validate env
  const config = loadProjectConfig(path.resolve(opts.config));

  // Load personas + scenarios
  const personas = loadPersonas(resolvePersonasPath(opts.personas));
  const loadWarnings: string[] = [];
  const scenarios = loadScenarios(path.resolve(opts.scenarios), (text) => loadWarnings.push(text));
  for (const w of loadWarnings) console.warn(chalk.yellow(`[WARNING] ${w}`));

  // Filter
  let scenarioList = Array.from(scenarios.values());
  if (opts.scenario.length > 0) {
    scenarioList = scenarioList.filter((s) => opts.scenario.includes(s.id));
  }
  if (opts.mode) {
    scenarioList = scenarioList.filter((s) => (s.mode ?? "scripted") === opts.mode);
  }
  let allowedPersonaIds = new Set(personas.keys());
  if (opts.persona.length > 0) {
    allowedPersonaIds = new Set(opts.persona);
  }

  // An autonomous scenario's start_url may use `${env.X}`, as a visit step
  // may; only the scenarios that will run need their variables set.
  const matrix = fillMatrixStartUrls(buildExecutionMatrix(scenarioList, allowedPersonaIds));

  if (matrix.length === 0) {
    throw new Error(
      "Empty execution matrix. Check --scenario / --persona filters and scenario applies_to lists.",
    );
  }

  // A run whose steps need no model needs no key, sends no page anywhere, and
  // so has nothing to ask consent for. A dry run starts nothing at all.
  const scenariosToRun = new Set(matrix.map((m) => m.scenario));
  const needsModel = [...scenariosToRun].some((scenario) => modelWork(scenario).length > 0);
  validateEnv([]);
  if (!opts.dryRun && needsModel) {
    if (!process.env.ANTHROPIC_API_KEY) throw new MissingKeyError(scenariosToRun);
    await ensureConsent({ cliAutoConsent: opts.autoConsent });
  }

  console.log(chalk.cyan(`\n[pixelcheck] ${config.project_name}`));
  console.log(chalk.gray(`  Config: ${opts.config}`));
  console.log(chalk.gray(`  Personas loaded: ${personas.size}`));
  console.log(chalk.gray(`  Scenarios loaded: ${scenarios.size}`));
  console.log(chalk.gray(`  Matrix size: ${matrix.length}`));
  console.log(
    chalk.gray(
      needsModel
        ? `  Models: default=${config.models.default} critic=${config.models.critic} cu=${config.models.computer_use}`
        : "  Models: none, no step of this run uses one",
    ),
  );

  if (opts.dryRun) {
    console.log(chalk.green("\n[DRY-RUN] Matrix:"));
    for (const m of matrix) {
      console.log(`  - ${m.scenario.id} × ${m.personaId}`);
    }
  }

  // Said before any URL is probed. A dry run starts nothing, so it needs nothing.
  if (!opts.dryRun) await requireAgentFor(matrix.map((m) => m.scenario));

  const netGuard = guardMode(opts.guard);

  // URL pre-flight: HEAD probe every concrete visit URL before running any
  // LLM-spending step. Catches 404s / DNS issues / SSL problems for free.
  if (opts.preflight !== false) {
    console.log(chalk.gray("\n[preflight] Probing visit URLs..."));
    const matrixWithPersona = matrix
      .map((m) => {
        const persona = personas.get(m.personaId);
        if (!persona) return null;
        return { scenario: m.scenario, persona: resolvePersonaSecrets(persona) };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);
    const stripeSecrets = getStripeSecrets();
    const issues = await preflightUrls(matrixWithPersona, {
      stripeSecrets,
      timeoutMs: 10000,
      guard: {
        run: await RunGuard.prepare(netGuard, matrixWithPersona.map((m) => m.persona)),
        urls: (scenario, persona) => writtenUrls(config, scenario, persona, stripeSecrets),
      },
    });
    if (issues.length > 0) {
      console.log(
        chalk.red(`[preflight] FAIL — ${issues.length} URL(s) unreachable:`),
      );
      for (const i of issues) {
        console.log(
          chalk.red(
            `  ${i.status} ${i.url}  (${i.scenario}/${i.step}, persona=${i.persona})`,
          ),
        );
        if (i.message) console.log(chalk.gray(`      ${i.message}`));
      }
      throw new Error(
        `URL pre-flight failed. Fix the URLs in your scenarios or use --no-preflight to bypass (not recommended — wastes LLM budget on guaranteed failures).`,
      );
    }
    console.log(chalk.green("[preflight] All URLs OK"));
  }

  if (opts.dryRun) {
    return;
  }

  const baselineDir =
    opts.baseline === false
      ? undefined
      : path.resolve(typeof opts.baseline === "string" ? opts.baseline : "baselines");

  const { audit, warnings: runWarnings } = await runAudit({
    config,
    personas,
    scenarios: scenarioList,
    matrix,
    outputRoot: path.resolve(opts.out),
    concurrency: opts.concurrency,
    budgetUsd: opts.budget,
    headless: !opts.headed,
    tag: opts.tag,
    baselineDir,
    recordTrace: opts.trace,
    observe: opts.observe,
    observerPort: opts.observePort,
    netGuard,
    allowCustomHandlers: opts.allowCustomHandlers,
  });

  const warnings = [...loadWarnings, ...runWarnings];

  // Persist reports
  const reportsDir = path.resolve(opts.out);
  const runDir = path.join(reportsDir, audit.run_id);
  fs.mkdirSync(runDir, { recursive: true });

  // Save to history DB (before reports so trend chart includes this run)
  try {
    saveAuditToHistory(audit, reportsDir);
    console.log(chalk.gray("  [history] Saved to history.db"));
  } catch (histErr) {
    console.warn(
      chalk.yellow(
        `  [history] Failed to save: ${histErr instanceof Error ? histErr.message : String(histErr)}`,
      ),
    );
  }

  // Persisting the reports must not throw away the audit.
  //
  // The PDF writer below already works this way, with a comment saying the
  // audit remains complete when it fails. The same is true of the other four,
  // and they did not: on a full disk, `writeJsonReport` threw and the process
  // died with a raw ENOSPC. Measured on a three-unit matrix pointed at a 2 MB
  // volume — fifty seconds of browser launches and LLM calls, real money spent,
  // and the user saw no verdict, no counts and no cost. Only the write failed;
  // the audit had finished.
  const writeFailures: string[] = [];
  const tryWrite = (label: string, fn: () => string): string | null => {
    try {
      return fn();
    } catch (err) {
      writeFailures.push(
        `${label}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  const jsonPath = tryWrite("audit.json", () => writeJsonReport(audit, runDir));
  const htmlPath = tryWrite("audit.html", () =>
    writeHtmlReport(audit, runDir, reportsDir, { warnings }),
  );
  const mdPath = tryWrite("summary.md", () =>
    writeMarkdownSummary(audit, runDir),
  );
  const spaPath = tryWrite("audit-explorer.html", () =>
    writeSpaReport(audit, runDir, { warnings }),
  );
  for (const w of runWarnings) console.warn(chalk.yellow(`[WARNING] ${w}`));

  // Resolve locale: --locale CLI arg overrides config.default_locale,
  // which itself defaults to 'en'. Unknown codes fall back to 'en' via
  // normaliseLocale (handles "zh", "ja-JP", case mismatches, etc).
  const reportLocale: Locale = normaliseLocale(
    opts.locale ?? config.default_locale,
  );

  // Stakeholder-facing PDF (default: on; --no-pdf to skip during local
  // iteration). PDF generation spawns a fresh chromium for the print
  // render — adds ~2s but the result is the artefact PMs / executives
  // / customers actually consume. Failures are non-fatal: the audit
  // remains complete and we just log a warning.
  let pdfPath: string | null = null;
  if (opts.pdf !== false) {
    try {
      pdfPath = await writePdfReport(audit, runDir, { locale: reportLocale });
    } catch (err) {
      console.warn(
        chalk.yellow(
          `  [pdf] Failed to render audit.pdf: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }

  // CI-friendly output formats. --ci-format selects which to emit:
  //   "auto" (default): emit all four when a CI environment is detected,
  //                     none on a developer laptop (so /tmp/audit-runs/
  //                     stays clean during local iteration)
  //   "all":            force-emit all four regardless of environment
  //   "none":           skip all CI formats
  //   "junit,sarif,..": comma-separated subset
  const ciSet = resolveCiFormats(opts.ciFormat);
  const ciOutputs: Record<string, string> = {};
  // Same treatment as the four above: a CI artefact that cannot be written is
  // worth reporting, not worth losing the run over.
  for (const [name, on, write] of [
    ["junit", ciSet.has("junit"), () => writeJunitXmlReport(audit, runDir)],
    ["sarif", ciSet.has("sarif"), () => writeSarifReport(audit, runDir)],
    ["jsonl", ciSet.has("jsonl"), () => writeJsonLinesReport(audit, runDir)],
    ["gha", ciSet.has("gha"), () => writeGithubAnnotationsReport(audit, runDir)],
  ] as Array<[string, boolean, () => string]>) {
    if (!on) continue;
    const written = tryWrite(name, write);
    if (written) ciOutputs[name] = written;
  }

  // When running inside GitHub Actions, also stream the annotations to
  // stderr so they attach inline to PR diffs without the user needing to
  // wire a separate workflow step. Other CI vendors don't have an
  // equivalent inline-annotation stdio convention.
  if (detectCiEnvironment() === "github-actions") {
    for (const line of renderGithubAnnotations(redactDeep(audit, buildRedactPatterns(audit.redact_patterns ?? [])))) {
      process.stderr.write(line + "\n");
    }
  }

  await notifySlack(audit);
  await notifyTelegram(audit);

  // Reliability stack stats
  const allSteps = audit.results.flatMap((r) => r.steps);
  const methodCounts: Record<string, number> = {};
  for (const s of allSteps) {
    const method = s.execution_method ?? "stagehand";
    methodCounts[method] = (methodCounts[method] ?? 0) + 1;
  }
  const totalActSteps = allSteps.filter(
    (s) => s.step_type === "act" || s.step_type === "extract" || s.step_type === "observe",
  ).length;

  console.log("");
  console.log(chalk.cyan("[pixelcheck] Complete"));
  if (jsonPath) console.log(`  JSON:    ${jsonPath}`);
  if (htmlPath) console.log(`  HTML:    ${htmlPath}`);
  if (spaPath) console.log(`  SPA:     ${spaPath}`);
  if (mdPath) console.log(`  Summary: ${mdPath}`);
  if (pdfPath) console.log(`  PDF:     ${pdfPath}`);
  for (const [name, p] of Object.entries(ciOutputs)) {
    console.log(`  ${name.toUpperCase().padEnd(7)} ${p}`);
  }
  console.log("");
  console.log(
    `  ${chalk.green("PASS")} ${audit.summary.pass}  ` +
      `${chalk.yellow("WARN")} ${audit.summary.pass_with_issues}  ` +
      `${chalk.red("FAIL")} ${audit.summary.fail}  ` +
      `(${audit.summary.critical_issues} critical issues)`,
  );
  for (const line of failedStepLines(audit)) console.log(`    ${line}`);
  console.log(`  Cost: $${audit.summary.total_cost_usd.toFixed(3)}`);
  reportEnvironmentFailures(audit);
  printNetworkGuard(audit.network_guard);

  // Say when the run covered less of the matrix than it planned to.
  //
  // Units skipped for budget, or dropped because their persona was missing,
  // return from the runner without pushing a result — so `summary.total` is
  // the executed count, not the planned one. A three-unit matrix truncated
  // after the first reports `total: 1` and "FAIL 1", which is indistinguishable
  // from a one-unit matrix that ran to completion. Had that unit passed, it
  // would have read as a clean audit of the whole matrix.
  //
  // Measured: matrix of 3, --budget 0.02, -j 1 → 2 "unit skipped" events, and
  // nothing in the summary or the JSON report mentioning them.
  // Prefer what the run recorded over what this process happens to hold.
  // They agree here, but `summary.planned` is what a consumer reading
  // audit.json sees, and the two must not be able to disagree unnoticed.
  const planned = audit.summary.planned ?? matrix.length;
  const executed = audit.results.length;
  if (executed < planned) {
    console.log("");
    console.log(
      chalk.yellow(
        `  ${planned - executed} of ${planned} planned unit(s) did not run.`,
      ),
    );
    console.log(
      chalk.gray(
        "    The counts above cover the " +
          `${executed} that did. Common cause: the budget cap stopped new units.`,
      ),
    );
  }

  // A unit that should have scores and has none was never evaluated, and must
  // not be summarised as though it had been. (One without a step that gives a
  // score is judged by its steps.)
  //
  // With the API unreachable, the vision step fails, the step is recorded as a
  // warning, and the unit becomes `pass_with_issues`. The run then prints
  // "PASS 0  WARN 3  FAIL 0  (0 critical issues)" — a near-clean bill of health
  // for a site nothing ever looked at. Worse than the disk-full and
  // missing-browser cases, which at least look bad; this one looks like good
  // news, and CI sees exit 2 and moves on.
  //
  // The data was already right: `scores: []` and `overall_score: 0`. Only the
  // reading was wrong.
  const unevaluated = unevaluatedUnits(audit.results, scenarios);
  if (unevaluated.length > 0) {
    console.log("");
    console.log(
      chalk.red(
        `  ${unevaluated.length} of ${audit.results.length} unit(s) produced no scores — they were not evaluated.`,
      ),
    );
    const reasons = new Set<string>();
    for (const r of unevaluated) {
      for (const s of r.steps) {
        if (s.status !== "pass" && s.error) reasons.add(s.error.split("\n")[0]!.slice(0, 90));
      }
    }
    for (const reason of [...reasons].slice(0, 3)) {
      console.log(chalk.gray(`    ${reason}`));
    }
    console.log(
      chalk.gray(
        "    The counts above describe steps that ran, not a verdict on the site.",
      ),
    );
  }

  // Say what could not be saved, after the verdict rather than instead of it.
  if (writeFailures.length > 0) {
    console.log("");
    console.log(
      chalk.red(
        `  The audit finished, but ${writeFailures.length} report(s) could not be written:`,
      ),
    );
    for (const f of writeFailures) console.log(chalk.gray(`    ${f}`));
    console.log(
      chalk.gray(
        "    The counts and cost above are real. Free space or use --out to write elsewhere.",
      ),
    );
  }

  // Show reliability stack breakdown if any fallbacks were used
  if (totalActSteps > 0) {
    const stagehand = methodCounts["stagehand"] ?? 0;
    const selectorHint = methodCounts["selector_hint"] ?? 0;
    const mutation = methodCounts["instruction_mutation"] ?? 0;
    const computerUse = methodCounts["computer_use"] ?? 0;
    const effective = allSteps.filter(
      (s) => s.status === "pass" || s.status === "warn",
    ).length;
    const total = allSteps.length;
    const rate = total > 0 ? ((effective / total) * 100).toFixed(1) : "0";
    console.log(
      chalk.gray(
        `  Reliability: ${rate}% effective (stagehand=${stagehand} selector_hint=${selectorHint} mutation=${mutation} computer_use=${computerUse})`,
      ),
    );
  }
  console.log("");

  // Overall score for the quality gate: the average of the scored units. A
  // unit that was not scored is left out, not counted as 0, so a passing
  // functional scenario does not drag the score under --min-score.
  const gateScore = averageUnitScore(audit.results);
  const overallScore = gateScore.average ?? 0;

  // Exit-code contract (documented for CI):
  //   0 = clean pass
  //   1 = one or more scenarios FAILED (functional break) — most severe;
  //       or the network guard refused an address a page asked for
  //   2 = passed with warnings (non-critical issues)
  //   3 = quality-gate regression: overall score below --min-score
  // Distinct codes let CI tell a score regression apart from a functional
  // failure; before, both were 1 and a warn=2 was masked whenever the gate
  // tripped. Precedence: a hard failure (1) dominates a gate regression (3),
  // which dominates warnings (2).
  // A run whose artefacts never reached disk must not report success, or CI
  // treats "nothing was written" as "everything passed".
  // Nothing evaluated is not a pass. Without this the run exits 2 ("passed
  // with warnings") and CI treats an outage as a green build.
  if (unevaluated.length === audit.results.length && audit.results.length > 0) {
    process.exit(1);
  }
  if (writeFailures.length > 0) process.exit(1);
  // What the guard refused is missing from the pages, so the verdict covers
  // less than it says.
  if (guardRefusedSomething(audit.network_guard)) process.exit(1);
  if (audit.summary.fail > 0) process.exit(1);

  if (opts.minScore !== undefined && gateScore.average === null) {
    console.log(chalk.red(`[QUALITY GATE] No scenario of this run gives a score, so --min-score ${opts.minScore} cannot be met — failing build.`));
    process.exit(3);
  }
  if (opts.minScore !== undefined && overallScore < opts.minScore) {
    console.log(
      chalk.red(
        `[QUALITY GATE] Overall score ${overallScore.toFixed(1)} < minimum ${opts.minScore} — failing build.` +
          (gateScore.scored < gateScore.total
            ? ` (${gateScore.scored} of ${gateScore.total} units scored)`
            : ""),
      ),
    );
    process.exit(3);
  }

  if (audit.summary.pass_with_issues > 0) process.exit(2);
  process.exit(0);
}

/** What `--guard` and `--no-guard` ask for; without either, the guard is on wherever it can be used. */
function guardMode(flag: boolean | undefined): NetGuardMode {
  return flag === undefined ? "auto" : flag ? "on" : "off";
}

/**
 * Say where the report of a finished run is (`base` with .md and .json), and
 * its warnings. The command fails when one of the two could not be written.
 */
function printReport(label: string, base: string, warnings: readonly string[] = []): void {
  if (fs.existsSync(`${base}.md`)) console.log(`${label}${base}.md`);
  for (const line of warnings) console.error(chalk.yellow(`  [WARNING] ${line}`));
  if (![".md", ".json"].every((ext) => fs.existsSync(base + ext))) process.exitCode = 1;
}

/** Say what the network guard refused, or why it was not used. */
function printNetworkGuard(summary: NetworkGuardSummary | undefined): void {
  const lines = networkGuardLines(summary);
  if (lines.length === 0) return;
  console.log("");
  for (const [i, line] of lines.entries()) console.log(i === 0 ? chalk.yellow(`  ${line}`) : chalk.gray(`    ${line}`));
}

function guardRefusedSomething(summary: NetworkGuardSummary | undefined): boolean {
  return summary !== undefined && summary.blocked.length > 0;
}

function collect(value: string, prev: string[]): string[] {
  return prev.concat([value]);
}

/** Refused when it is not a number: NaN as a budget is no budget at all. */
function parseIntOpt(value: string): number {
  if (!/^\s*\d+\s*$/.test(value)) throw new InvalidArgumentError("It takes a whole number, such as 3.");
  return parseInt(value, 10);
}

/** Refused here, before anything runs, as `runAudit` would later. */
function runTagOpt(value: string): string {
  try {
    checkedTag(value);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
  return value;
}

function parseFloatOpt(value: string): number {
  const number = value.trim() === "" ? NaN : Number(value);
  if (!(number >= 0)) throw new InvalidArgumentError("It takes a number, such as 0.5, without a unit.");
  return number;
}

interface BenchmarkCliOpts {
  tasks: string;
  personas: string;
  out: string;
  tag: string;
  costMode: "max" | "balanced" | "economy";
  perTaskBudget?: number;
  totalBudget?: number;
  limit?: number;
  tags?: string;
  difficulties?: string;
  guard?: boolean;
}

interface CalibrateCliOpts {
  fixtures: string;
  model: string;
  tag: string;
  out: string;
  minAgreement?: number;
  maxDistance?: number;
  minFullyAligned?: number;
}

interface PersonaGenCliOpts {
  country: string;
  device?: string;
  tier?: string;
  id?: string;
  out?: string;
}
