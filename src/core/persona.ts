import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, YAMLError } from "yaml";
import { z } from "zod";
import { readEnvForFile, refusePrivateEnv } from "./private-env.js";
import { PersonaSchema, type Persona } from "./types.js";
import { isSecretCredentialName } from "./url-redaction.js";

/** Said in place of what the parser found, which can repeat the file's text. */
const CREDENTIAL = { error: "a credential is text (a number in quotes), or `value` with `secret: true` or `secret: false`" };

/** A persona as a file has it: a credential there can say itself whether it is secret. */
const PersonaFileSchema = PersonaSchema.omit({ secret_credentials: true }).extend({
  test_credentials: z
    .record(z.string(), z.union([z.string(), z.strictObject({ value: z.string(CREDENTIAL), secret: z.boolean(CREDENTIAL).optional() }, CREDENTIAL)], CREDENTIAL))
    .optional(),
});

function personaOf({ test_credentials, ...rest }: z.infer<typeof PersonaFileSchema>): Persona {
  if (!test_credentials) return rest;
  const all = Object.entries(test_credentials);
  const said = all.flatMap(([name, c]) => (typeof c === "string" || c.secret === undefined ? [] : [[name, c.secret] as const]));
  return {
    ...rest,
    test_credentials: Object.fromEntries(all.map(([name, c]) => [name, typeof c === "string" ? c : c.value])),
    ...(said.length > 0 && { secret_credentials: Object.fromEntries(said) }),
  };
}

/** Whether the credential `name` is kept from models and reports: as the persona's file says, else by the name. */
export function isSecretCredential(persona: { secret_credentials?: unknown }, name: string): boolean {
  const said = (persona.secret_credentials ?? {}) as Record<string, boolean>;
  return Object.hasOwn(said, name) ? said[name]! : isSecretCredentialName(name);
}

/**
 * Locate the personas/ directory bundled with the npm package. Resolved
 * relative to this compiled module (dist/core/persona.js → <pkg>/personas).
 * Returns null if not found.
 */
export function resolveBundledPersonasDir(): string | null {
  try {
    const candidate = fileURLToPath(new URL("../../personas", import.meta.url));
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // import.meta.url may not be a file URL under some bundlers
  }
  return null;
}

/**
 * Resolve a personas directory: prefer an existing user-supplied path, else
 * fall back to the bundled personas/. Without this, MCP tools resolved a
 * CWD-relative "./personas" that almost never exists for a global/MCP install,
 * so the persona feature silently no-op'd for every MCP user — the same class
 * of bug fixed for the CLI in v1.0.1 but never wired into MCP.
 */
export function resolvePersonasDir(userPath?: string): string {
  if (userPath) {
    const resolved = path.resolve(userPath);
    if (fs.existsSync(resolved)) return resolved;
  }
  const bundled = resolveBundledPersonasDir();
  if (bundled) return bundled;
  return path.resolve(userPath ?? "personas");
}

/** The personas that came with the package. */
const bundled = new WeakSet<Persona>();

/**
 * The personas of a project: the bundled ones, with those in `dir` added,
 * and in place of a bundled one with the same id. There may be no `dir`.
 */
export function loadProjectPersonas(dir: string): Map<string, Persona> {
  const packaged = resolveBundledPersonasDir();
  if (!packaged) return loadPersonas(dir);
  return new Map([...loadPersonas(packaged), ...(fs.existsSync(dir) ? loadPersonas(dir) : [])]);
}

/** How many personas there are and from where: `20 (1 from ./personas, 19 built in)`. */
export function personaCount(personas: Map<string, Persona>, dir: string): string {
  const builtIn = [...personas.values()].filter((p) => bundled.has(p)).length;
  const own = personas.size - builtIn;
  return own === 0 ? `${builtIn} built in` : `${personas.size} (${own} from ${dir}, ${builtIn} built in)`;
}

/**
 * Load all persona YAML files from a directory.
 */
export function loadPersonas(dir: string): Map<string, Persona> {
  if (!fs.existsSync(dir)) {
    throw new Error(`Personas directory not found: ${dir}`);
  }

  // Sorted: readdir order differs between file systems, and the map's order
  // is what list_personas shows and what the default falls back to.
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();

  const map = new Map<string, Persona>();
  const fileOf = new Map<string, string>();
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const persona = loadPersonaFile(fullPath);
    if (map.has(persona.id)) {
      throw new Error(
        `Duplicate persona id "${persona.id}" in ${file} and ${fileOf.get(persona.id)}`,
      );
    }
    map.set(persona.id, persona);
    fileOf.set(persona.id, file);
  }
  if (path.resolve(dir) === resolveBundledPersonasDir()) for (const persona of map.values()) bundled.add(persona);
  return map;
}

/**
 * The persona used when a call names none, or names one that does not exist:
 * a US desktop, else an English desktop, else any desktop, else the first id
 * in sort order. Chosen by these rules, not by load order, so every machine
 * picks the same one. The bundled set has no US desktop, so it is
 * `uk-english-power-desktop`. A project's own personas come first: a bundled
 * one is used without being named only when there are no others.
 */
export function defaultPersona(personas: Map<string, Persona>): Persona {
  const own = [...personas.values()].filter((p) => !bundled.has(p));
  const all = (own.length > 0 ? own : [...personas.values()]).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const desktop = all.filter((p) => p.device_class === "desktop");
  const pick =
    desktop.find((p) => p.country === "US") ??
    desktop.find((p) => /^en(glish)?\b/i.test(p.language ?? "")) ??
    desktop[0] ??
    all[0];
  if (!pick) throw new Error("no personas available");
  return pick;
}

/**
 * Errors name the file and the kind of problem, never the file's text: a
 * persona folder can be any folder the caller names, and the error goes
 * back to the caller. The YAML parser's message quotes the failing line,
 * so only its position is kept.
 */
export function loadPersonaFile(filePath: string): Persona {
  const name = path.basename(filePath);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(`Could not read persona ${name}${code ? ` (${code})` : ""}.`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw) as unknown;
  } catch (err) {
    const pos = err instanceof YAMLError ? err.linePos?.[0] : undefined;
    const where = pos ? ` at line ${pos.line}, column ${pos.col}` : "";
    const code = err instanceof YAMLError ? ` (${err.code})` : "";
    // The parser's error is not attached as the cause: its message quotes
    // the file's text.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Invalid persona ${name}: not valid YAML${where}${code}.`);
  }
  const result = PersonaFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Invalid persona ${name}:\n${result.error.issues
        .map((e) => `  - ${schemaPath(e.path)}: ${e.message}`)
        .join("\n")}`,
    );
  }
  const persona = personaOf(result.data);
  try {
    if (persona.proxy_env) refusePrivateEnv(persona.proxy_env);
    for (const value of Object.values(persona.test_credentials ?? {})) {
      for (const m of value.matchAll(ENV_PLACEHOLDER)) refusePrivateEnv(m[1]!);
    }
  } catch (err) {
    throw new Error(`Invalid persona ${name}: ${(err as Error).message}`, { cause: err });
  }
  return persona;
}

/**
 * The field names in an issue's path, as far as the schema names them. A
 * key the file chose, such as an entry of `test_credentials`, is the
 * file's own text and is left out.
 */
function schemaPath(issuePath: ReadonlyArray<PropertyKey>): string {
  const out: string[] = [];
  let node: unknown = PersonaFileSchema;
  for (const seg of issuePath) {
    while (node instanceof z.ZodOptional || node instanceof z.ZodDefault) node = node.unwrap();
    if (node instanceof z.ZodObject && typeof seg === "string" && Object.hasOwn(node.shape, seg)) {
      out.push(seg);
      node = (node.shape as Record<string, unknown>)[seg];
    } else if (node instanceof z.ZodArray && typeof seg === "number") {
      out.push(String(seg));
      node = node.element;
    } else {
      break;
    }
  }
  return out.join(".");
}

/**
 * Resolve env vars referenced inside persona test_credentials, and derive
 * convenience fields like `url_locale` (the short ISO 639-1 form of `locale`,
 * commonly used in URL paths like /ja, /zh, /de).
 *
 * Soft resolution: if an env var is missing, leaves the placeholder in place.
 * Steps that actually use the credential will fail at substitution time.
 * This lets infra-smoke scenarios run without setting unused test credentials.
 */
export function resolvePersonaSecrets(persona: Persona): Persona {
  // Derive short locale (e.g. ja-JP → ja)
  const urlLocale = persona.locale.split("-")[0] ?? persona.locale;

  // Cast to extended shape so template substitution can read it
  const enriched = {
    ...persona,
    url_locale: urlLocale,
  } as Persona & { url_locale: string };

  const creds = persona.test_credentials;
  if (!creds) return enriched;

  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(creds)) {
    resolved[key] = resolveEnvPlaceholders(value);
  }
  return { ...enriched, test_credentials: resolved };
}

/** A variable in a credential's value: `${NAME}`. */
const ENV_PLACEHOLDER = /\$\{([A-Z0-9_]+)\}/g;

/** Fill each `${NAME}` that is set. Throws for one of PixelCheck's own secrets. */
export function resolveEnvPlaceholders(input: string): string {
  return input.replace(ENV_PLACEHOLDER, (match, name: string) => {
    const value = readEnvForFile(name);
    if (value === undefined) {
      return match;
    }
    return value;
  });
}
