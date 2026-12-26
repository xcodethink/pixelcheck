/**
 * Compile a generated test and run it against stand-ins that write down
 * every call, so that a test can say what the code does and with which
 * values, not how it is written.
 */
import ts from "typescript";

export interface GeneratedRun {
  title: string;
  /** `test` or `test.fixme`. */
  declared: "test" | "fixme";
  /** What `test.use` was given. */
  use: Record<string, unknown>;
  /** Every call on a page, in order: `page.locator("#a").fill("x")`. */
  calls: string[];
  /** The handlers given to `page.route` and the like, by their address pattern. */
  routes: Array<{ url: string; handler: (route: unknown) => unknown }>;
}

/** The diagnostics of TypeScript about the text itself; a page's own globals are not looked up. */
export function syntaxErrors(code: string): string[] {
  const { diagnostics } = ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  return (diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const shown = (value: unknown): string => {
  const path = Object(value) === value ? PATHS.get(value as object) : undefined;
  if (path !== undefined) return path;
  if (typeof value === "function") return "fn";
  if (value instanceof RegExp) return String(value);
  if (Array.isArray(value)) return `[${value.map(shown).join(", ")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).map(([k, v]) => `${k}: ${shown(v)}`).join(", ")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
};

const PATHS = new WeakMap<object, string>();

export async function runGenerated(code: string, env: Record<string, string> = {}): Promise<GeneratedRun> {
  const run: GeneratedRun = { title: "", declared: "test", use: {}, calls: [], routes: [] };
  /** Something whose every method is written down and answers with another of its kind. */
  const recorder = (path: string): object => {
    const target = function () {} as object;
    const proxy: object = new Proxy(target, {
      get: (_t, name) => {
        if (name === "then" || typeof name === "symbol") return undefined;
        if (/^\d+$/.test(name)) return recorder(`${path}[${name}]`);
        return (...args: unknown[]) => {
          const call = `${path}.${name}(${args.map(shown).join(", ")})`;
          const builds = /^(locator|getBy\w+|filter|first|nth|not|mouse|keyboard)$/.test(name);
          if (!builds) run.calls.push(call);
          if (name === "route") run.routes.push({ url: args[0] as string, handler: args[1] as (route: unknown) => unknown });
          return recorder(name === "waitForEvent" ? `<${String(args[0])}>` : call);
        };
      },
    });
    PATHS.set(proxy, path);
    return proxy;
  };
  const withKeyboard = (path: string): object => {
    const page = recorder(path) as Record<string, unknown>;
    return new Proxy(page, { get: (t, name) => (name === "keyboard" || name === "mouse" ? recorder(`${path}.${name}`) : Reflect.get(t, name)) });
  };

  let body: ((fixtures: object) => Promise<void>) | undefined;
  const declare = (how: GeneratedRun["declared"]) => (title: string, fn: typeof body) => {
    run.title = title;
    run.declared = how;
    body = fn;
  };
  const test = Object.assign(declare("test"), {
    fixme: declare("fixme"),
    use: (options: Record<string, unknown>) => void Object.assign(run.use, options),
    setTimeout: (ms: number) => void run.calls.push(`test.setTimeout(${ms})`),
    info: () => recorder("test.info()"),
  });
  const expectStub = (target: object) => recorder(`expect(${PATHS.get(target) ?? shown(target)})`);

  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const load = new Function("require", "exports", "process", js) as (require: (name: string) => unknown, exports: object, process: object) => void;
  load(
    (name) => {
      if (name !== "@playwright/test") throw new Error(`the test imports ${name}`);
      return { test, expect: expectStub };
    },
    {},
    { env },
  );
  if (!body) throw new Error("no test was declared");
  const page = withKeyboard("page");
  PATHS.set(page, "page");
  await body({ page, context: recorder("context") });
  return run;
}
