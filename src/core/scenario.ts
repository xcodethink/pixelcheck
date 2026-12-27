import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { isSecretCredential } from "./persona.js";
import { getLogger } from "./logger.js";
import { refusePrivateEnv } from "./private-env.js";
import { scenarioProblems } from "./scenario-checks.js";
import { ScenarioSchema, type Scenario } from "./types.js";

/** Takes one sentence about something in a scenario file that is ignored; without it the sentence goes to the log. */
export type OnScenarioWarning = (text: string) => void;

const logWarning: OnScenarioWarning = (text) => getLogger("scenario").warn(text);

export function loadScenarios(dir: string, onWarning: OnScenarioWarning = logWarning): Map<string, Scenario> {
  if (!fs.existsSync(dir)) {
    throw new Error(`Scenarios directory not found: ${dir}`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();

  const map = new Map<string, Scenario>();
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const scenario = loadScenarioFile(fullPath, onWarning);
    if (map.has(scenario.id)) {
      throw new Error(`Duplicate scenario id "${scenario.id}" in ${file}`);
    }
    map.set(scenario.id, scenario);
  }
  return map;
}

export function loadScenarioFile(filePath: string, onWarning: OnScenarioWarning = logWarning): Scenario {
  const raw = fs.readFileSync(filePath, "utf-8");
  const parsed = parseYaml(raw) as unknown;
  refuseSimulationIn(parsed, filePath);
  const result = ScenarioSchema.safeParse(parsed);
  const { errors, warnings } = scenarioProblems(parsed);
  if (!result.success || errors.length > 0) {
    const schemaErrors = result.error?.issues.map((e) => `${e.path.join(".")}: ${e.message}`) ?? [];
    throw new Error(`Invalid scenario ${path.basename(filePath)}:\n${[...schemaErrors, ...errors].map((e) => `  - ${e}`).join("\n")}`);
  }
  refusePrivateEnvIn(result.data, filePath);
  for (const text of warnings) onWarning(`${path.basename(filePath)}: ${text}`);
  placeHandlers(result.data, path.dirname(path.resolve(filePath)));
  return result.data;
}

/** A `custom` step names its file as seen from the scenario file. A name that is no file there is left as it is: it can be a package or a URL. */
function placeHandlers(scenario: Scenario, folder: string): void {
  for (const step of scenario.steps ?? []) {
    if (step.type !== "custom" || path.isAbsolute(step.handler)) continue;
    const file = path.resolve(folder, step.handler);
    if (/^\.{1,2}[/\\]/.test(step.handler) || fs.existsSync(file)) step.handler = file;
  }
}

/** A report is about the real site: a scenario cannot simulate the network, as `see` and `act` can. */
function refuseSimulationIn(scenario: unknown, filePath: string): void {
  if (typeof scenario !== "object" || scenario === null) return;
  const field = ["mocks", "offline"].find((name) => name in scenario);
  if (field === undefined) return;
  throw new Error(`Invalid scenario ${path.basename(filePath)}: \`${field}\` is not for scenarios; their reports are about the real site.`);
}

/** Refuse a scenario file that names a private variable before anything runs or is spent. */
function refusePrivateEnvIn(scenario: Scenario, filePath: string): void {
  try {
    for (const m of JSON.stringify(scenario).matchAll(/\$\{env\.([\w.]+)\}/g)) refusePrivateEnv(m[1]!);
  } catch (err) {
    throw new Error(`Invalid scenario ${path.basename(filePath)}: ${(err as Error).message}`, { cause: err });
  }
}

/**
 * Every environment variable a scenario has interpolated, in load order.
 *
 * `${env.X}` reads any variable the process has except PixelCheck's own
 * secrets (see private-env.ts), and can place it in a URL, an `act`
 * instruction or a `computer_use` task. A step declaring
 * `visit: https://example.test/?k=${env.AWS_SECRET_ACCESS_KEY}` sends the
 * value to whatever host the scenario names.
 *
 * That is a reasonable capability for a file the operator wrote. It is not
 * reasonable for one they copied, from a team repository, a template or an
 * example bundle, which is what scenario files often are. Which of the
 * operator's own variables a scenario needs cannot be told from here, so
 * those are read, and recorded: the operator can see which, and their
 * values are added to the redaction patterns. Only a few names are redacted
 * without that, and AWS_SECRET_ACCESS_KEY, GITHUB_TOKEN and DATABASE_URL
 * are not among them.
 */
const interpolatedEnvKeys = new Set<string>();

/** Names of the environment variables scenarios have read so far. */
export function readInterpolatedEnvKeys(): string[] {
  return [...interpolatedEnvKeys];
}

/** Test seam: the record is process-global otherwise. */
export function _resetInterpolatedEnvKeysForTests(): void {
  interpolatedEnvKeys.clear();
}

/**
 * Substitute placeholders in a string.
 *
 * Supported forms:
 *   ${persona.field}        — persona property by path
 *   ${env.VAR_NAME}         — process.env lookup; throws for one of
 *                             PixelCheck's own secrets
 *   ${stripe.card_number}   — Stripe test card values from env
 *   ${store.key}            — values stashed by previous steps (e.g. temp_inbox_address)
 */
export function substituteTemplate(
  input: string,
  context: {
    persona?: Record<string, unknown>;
    env?: Record<string, string>;
    stripe?: Record<string, string>;
    store?: Record<string, unknown>;
  },
): string {
  return input.replace(
    /\$\{([\w.]+)\}/g,
    (_match, expr: string) => {
      const parts = expr.split(".");
      const root = parts[0];
      const rest = parts.slice(1);

      if (root === "persona" && context.persona) {
        let value: unknown = context.persona;
        for (const key of rest) {
          if (value && typeof value === "object" && key in value) {
            value = (value as Record<string, unknown>)[key];
          } else {
            return _match;
          }
        }
        return String(value);
      }
      if (root === "env" && context.env) {
          const key = rest.join(".");
          refusePrivateEnv(key);
          const value = context.env[key];
          // Only record a hit: an unresolved `${env.X}` is left literal and
          // nothing leaves the process, so recording it would be noise.
          if (value !== undefined) interpolatedEnvKeys.add(key);
          return value ?? _match;
      }
      if (root === "stripe" && context.stripe) {
        return context.stripe[expr] ?? _match;
      }
      if (root === "store" && context.store) {
        const key = rest.join(".");
        const v = context.store[key];
        return v !== undefined ? String(v) : _match;
      }
      return _match;
    },
  );
}

/**
 * A step's text for a model, filled as `substituteTemplate` fills it except
 * that no secret is written into it. Each `${env.X}` that is set becomes the
 * placeholder `%X%`, and each `${persona.test_credentials.name}` that is
 * secret (as its file says, else every one but an account name) becomes
 * `%persona.test_credentials.name%`; the values go in `variables` under those
 * names. The browser agent puts a placeholder's value into what it types
 * without the model seeing it; a model that only reads the text gets the
 * placeholder. An `${env.X}` filled this way is recorded like any other, so
 * its value still joins the report's redaction patterns.
 */
export function substituteTemplateForModel(
  input: string,
  context: Parameters<typeof substituteTemplate>[1],
): { text: string; variables: Record<string, string> } {
  const variables: Record<string, string> = {};
  const has = (name: string) => Object.prototype.hasOwnProperty.call(variables, name);
  const placeholder = (name: string, value: string): string => {
    let key = name;
    for (let n = 2; has(key) && variables[key] !== value; n++) key = `${name}_${n}`;
    variables[key] = value;
    return `%${key}%`;
  };
  const held = input.replace(/\$\{([\w.]+)\}/g, (match, expr: string) => {
    const [root, ...rest] = expr.split(".");
    if (root === "env" && context.env) {
      const key = rest.join(".");
      refusePrivateEnv(key);
      const value = context.env[key];
      if (value === undefined) return match;
      interpolatedEnvKeys.add(key);
      return placeholder(key, value);
    }
    if (root === "persona" && context.persona && rest.length === 2 && rest[0] === "test_credentials") {
      const credentials = context.persona.test_credentials;
      const name = rest[1]!;
      if (
        credentials &&
        typeof credentials === "object" &&
        Object.prototype.hasOwnProperty.call(credentials, name) &&
        isSecretCredential(context.persona, name)
      ) {
        return placeholder(expr, String((credentials as Record<string, unknown>)[name]));
      }
    }
    return match;
  });
  return { text: substituteTemplate(held, context), variables };
}

/**
 * An autonomous scenario with each `${env.X}` in its `start_url` filled from
 * `env`, as a scripted scenario's visit step is filled. Throws when a
 * variable it names is not set, rather than leaving the run to open the
 * literal text. Only for a scenario loaded from a file the operator chose:
 * `audit_url` and `explore_url` build theirs from the URL the client gave,
 * which is never filled, since a page could have chosen it.
 */
export function fillStartUrl(scenario: Scenario, env: NodeJS.ProcessEnv = process.env): Scenario {
  const raw = scenario.start_url;
  if (scenario.mode !== "autonomous" || !raw?.includes("${env.")) return scenario;
  const filled = substituteTemplate(raw, { env: env as Record<string, string> });
  const missing = [...new Set([...filled.matchAll(/\$\{env\.([\w.]+)\}/g)].map((m) => m[1]!))];
  if (missing.length > 0) {
    const one = missing.length === 1;
    throw new Error(
      `Scenario ${scenario.id}: start_url uses ${missing.map((k) => `\${env.${k}}`).join(", ")}, ` +
        `but ${one ? "that variable is" : "those variables are"} not set. Set ${missing.join(", ")}, or write the URL in start_url.`,
    );
  }
  return { ...scenario, start_url: filled };
}

/**
 * The execution matrix with each autonomous scenario's `start_url` filled
 * (see `fillStartUrl`). Only the scenarios in the matrix are filled, so a
 * scenario that `--persona` or its own `applies_to` leaves out does not need
 * its variables set. Each scenario is filled once.
 */
export function fillMatrixStartUrls<T extends { scenario: Scenario }>(
  matrix: T[],
  env: NodeJS.ProcessEnv = process.env,
): T[] {
  const filled = new Map<Scenario, Scenario>();
  return matrix.map((unit) => {
    let scenario = filled.get(unit.scenario);
    if (!scenario) {
      scenario = fillStartUrl(unit.scenario, env);
      filled.set(unit.scenario, scenario);
    }
    return { ...unit, scenario };
  });
}

/**
 * Check if a scenario uses autonomous mode.
 */
export function isAutonomous(scenario: Scenario): boolean {
  return scenario.mode === "autonomous";
}

/**
 * Build the (persona, scenario) execution matrix, respecting applies_to.
 */
export function buildExecutionMatrix(
  scenarios: Scenario[],
  personaIds: Set<string>,
): Array<{ scenario: Scenario; personaId: string }> {
  const matrix: Array<{ scenario: Scenario; personaId: string }> = [];
  for (const scenario of scenarios) {
    for (const personaId of scenario.applies_to.personas) {
      if (personaIds.has(personaId)) {
        matrix.push({ scenario, personaId });
      }
    }
  }
  return matrix;
}
