/* eslint-disable no-console -- CLI command output layer */
/**
 * `pixelcheck init` (no args) — interactive wizard for first-run setup.
 *
 * Why this exists:
 * The legacy `pixelcheck init <dir>` is non-interactive (CI-friendly).
 * For a human running `pixelcheck init` cold, an interactive wizard
 * prompting for project name / base URL / API key / first scenario is
 * the difference between a 30-second setup and a 5-minute one.
 *
 * Implementation: Node's built-in `node:readline/promises`. Zero new
 * dependencies (the project already has chalk for color).
 *
 * The wizard:
 *   1. Asks for project name (default: current dir name)
 *   2. Asks for base URL (default: http://localhost:3000)
 *   3. Detects ANTHROPIC_API_KEY in env; if missing, says what needs it
 *   4. Offers a second scenario (homepage-smoke.yaml)
 *   5. Optionally runs the quick checks of `pixelcheck doctor` at the end
 *
 * The answers may also come through a pipe, one line for each question.
 *
 * The wizard delegates to the same scaffolding logic the non-interactive
 * `init <dir>` already uses — see `scaffoldProject()`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

export interface WizardAnswers {
  projectDir: string;
  projectName: string;
  baseUrl: string;
  createSampleScenario: boolean;
  runDoctorAfter: boolean;
}

export interface InitInteractiveOptions {
  /** Default starting dir (caller passes process.cwd() unless overridden). */
  startDir?: string;
  /**
   * Test seam — supply a custom prompt fn (returns the next answer) so
   * unit tests can drive the wizard without reading stdin.
   */
  promptFn?: (question: string, defaultAnswer?: string) => Promise<string>;
}

/**
 * A prompt that returns the trimmed answer, or the default for an empty one.
 * Lines that arrive before their question (piped or pasted) are kept for it,
 * which `rl.question` does not do. When the input ends, or on Ctrl+C, the
 * open question throws.
 */
function readlinePrompt(
  rl: readline.Interface,
): NonNullable<InitInteractiveOptions["promptFn"]> {
  const lines = rl[Symbol.asyncIterator]();
  let closed = false;
  rl.once("close", () => (closed = true));
  return async (question, defaultAnswer) => {
    const text = `${question}${defaultAnswer !== undefined ? ` [${defaultAnswer}]` : ""}: `;
    if (closed) {
      output.write(text);
    } else {
      rl.setPrompt(text);
      rl.prompt();
    }
    const line = await lines.next();
    if (line.done) {
      output.write("\n");
      throw new Error(
        `No answer to "${question}", so nothing was written. ` +
          "To set up a project without questions: pixelcheck init <dir> --name <name> --url <url>",
      );
    }
    // A terminal shows what is typed; a pipe does not.
    if (!input.isTTY) output.write(`${line.value}\n`);
    return line.value.trim() || (defaultAnswer ?? "");
  };
}

/**
 * Run the interactive wizard. Returns the answers; the CALLER is
 * responsible for invoking the scaffolding logic (so cli.ts can reuse the
 * same `scaffoldProject` function the non-interactive `init <dir>`
 * already uses).
 */
export async function runInitInteractive(
  opts: InitInteractiveOptions = {},
): Promise<WizardAnswers> {
  const startDir = opts.startDir ?? process.cwd();

  let promptOnce: (
    question: string,
    defaultAnswer?: string,
  ) => Promise<string>;
  let rl: readline.Interface | undefined;

  if (opts.promptFn) {
    promptOnce = opts.promptFn;
  } else {
    rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    promptOnce = readlinePrompt(rl);
  }

  try {
    const intro = [
      "",
      "Welcome to PixelCheck — interactive setup",
      "================================================",
      "",
      "This wizard creates a new audit project with:",
      "  - config.yaml (project name + base URL + model defaults)",
      "  - scenarios/00-smoke.yaml (a starter scenario)",
      "",
      "Press Enter to accept the default in [brackets].",
      "",
    ];
    for (const line of intro) {
      console.log(line);
    }

    const projectDirInput = await promptOnce(
      "Project directory (relative or absolute path)",
      ".",
    );
    const projectDir = path.resolve(startDir, projectDirInput);

    const defaultName = path.basename(projectDir);
    const projectName = await promptOnce("Project name", defaultName);

    const baseUrl = await promptOnce(
      "Base URL of the application to audit",
      "http://localhost:3000",
    );

    const createSampleAnswer = await promptOnce(
      "Also write scenarios/homepage-smoke.yaml, a sample with an accessibility check? (y/n)",
      "y",
    );
    const createSampleScenario = /^y/i.test(createSampleAnswer);

    const runDoctorAnswer = await promptOnce(
      "Check the environment afterwards, without starting the browser? (y/n)",
      "y",
    );
    const runDoctorAfter = /^y/i.test(runDoctorAnswer);

    if (!process.env.ANTHROPIC_API_KEY) {
      console.log("");
      console.log("Note: ANTHROPIC_API_KEY is not set in your environment.");
      console.log(
        "      It is needed only for steps a model does, such as assert_visual in the",
      );
      console.log(
        "      starter scenario. Get one at https://console.anthropic.com, then:",
      );
      console.log(
        "      export ANTHROPIC_API_KEY=sk-ant-...",
      );
    }

    return {
      projectDir,
      projectName,
      baseUrl,
      createSampleScenario,
      runDoctorAfter,
    };
  } finally {
    if (rl) rl.close();
  }
}

/**
 * Sample 'homepage smoke' scenario YAML. Used by both the interactive
 * wizard (when the user opts in) and the non-interactive `init <dir>`
 * scaffolder when no scenarios/*.yaml files exist yet.
 */
export function sampleSmokeScenarioYaml(baseUrl: string): string {
  // Must be a schema-valid scenario: every step needs an `id`, the scenario
  // needs applies_to + scoring_dimensions, and only real step types are
  // allowed. The previous sample used `- type: see` (an MCP primitive, NOT a
  // scenario step) and omitted step ids / applies_to, so the single guided
  // first-run path failed Zod parse on the very first `run`.
  return [
    "id: homepage-smoke",
    "name: Homepage smoke audit",
    "priority: P0",
    `goal: "Verify the home page loads and the primary call-to-action is visible."`,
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
    "  - id: visit-home",
    "    type: visit",
    `    url: ${baseUrl}`,
    "  - id: a11y-home",
    "    type: assert_a11y",
    "    standard: wcag22aa",
    "  - id: assert-home-loads",
    "    type: assert_visual",
    `    instruction: "The home page loads fully with the primary call-to-action visible above the fold — no broken images, errors, or layout issues."`,
    "",
  ].join("\n");
}

/**
 * Write a sample scenario file to <projectDir>/scenarios/homepage-smoke.yaml.
 * Idempotent: skips if the file already exists. Returns the path written
 * (or null when skipped).
 */
export function writeSampleScenario(
  projectDir: string,
  baseUrl: string,
): string | null {
  const scenariosDir = path.join(projectDir, "scenarios");
  fs.mkdirSync(scenariosDir, { recursive: true });
  const filePath = path.join(scenariosDir, "homepage-smoke.yaml");
  if (fs.existsSync(filePath)) return null;
  fs.writeFileSync(filePath, sampleSmokeScenarioYaml(baseUrl), "utf8");
  return filePath;
}
