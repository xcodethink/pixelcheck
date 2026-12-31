/**
 * `pixelcheck open`, `see`, `click` and the other commands that do one thing
 * on a page that stays open: for assistants and scripts that use a shell and
 * no MCP server.
 *
 * Each is one call of one of the MCP server's tools, in the background
 * program that keeps the browser (src/daemon), and prints the tool's own
 * reply. `call` runs any tool, `tools` tells what each takes.
 *
 * Exit codes: 0 done, 1 not done (the page did not open, the element was not
 * there), 2 the command was wrong, or something around it (no browser
 * installed, a background program of another version is busy).
 */
import * as path from "node:path";
import { Option, type Command } from "commander";

import { BROWSER_NAMES } from "../core/browser/browser-name.js";
import { ELEMENT_NAMES } from "../core/element-names.js";
import { wordedForRun } from "../core/net-guard/settings-text.js";
import { loadProjectEnvFile } from "../core/project-env.js";
import { callDaemon, DaemonError, otherProjects, stopDaemons } from "../daemon/client.js";
import { daemonPlace } from "../daemon/place.js";
import type { ToolContent, ToolResult } from "../mcp/result.js";

/** The command was given wrongly: nothing was done. */
export class UsageError extends Error {}

export interface StepIo {
  out: (text: string) => void;
  err: (text: string) => void;
  stdin: () => Promise<string>;
  /** Where the command was given, from which its relative paths count. */
  cwd: string;
}

/** One call of a tool. */
export interface Step {
  tool: string;
  args: Record<string, unknown>;
  /** The caller wrote the arguments itself, as JSON, so advice may name them. */
  written?: true;
  /** What to do when no browser is open: open one, or say this and stop. */
  without: "open one" | { say: string; exit: 0 | 1 };
}

const NO_PAGE: Step["without"] = { say: "No page is open. Open one first: pixelcheck open <url>", exit: 1 };
const LOST =
  "The background program that kept the browser is gone: it crashed or was killed, and its pages with it. Open the page again: pixelcheck open <url>";

// ── what an argument means ──────────────────────────────────────────

/**
 * The element a command is about: its number in the last list (`e8`), its
 * role and name as they are in that list (`button "Save"`), or a CSS
 * selector.
 */
export function element(given: string): Record<string, unknown> {
  const text = given.trim();
  if (/^\[?(?:f\d+)?e\d+\]?$/.test(text)) return { ref: text };
  const named = /^([a-z]+) "(.+)"$/s.exec(text);
  if (named) return { find: { role: named[1], name: named[2] } };
  // Words alone are a valid selector, which no page has: `Sign in` means an <in> in a <Sign>.
  if (text === "" || (/^[\p{L}\p{N}\s]+$/u.test(text) && !text.split(/\s+/).every((word) => ELEMENT_NAMES.has(word.toLowerCase())))) {
    throw new UsageError(
      `${JSON.stringify(given)} names no element. Give its number in the list of \`pixelcheck see\` (e8), its role and name ('button "Save"'), or a CSS selector ("#save").`,
    );
  }
  return { selector: text };
}

export function viewport(given: string): { viewport_width: number; viewport_height: number } {
  const size = /^(\d+)x(\d+)$/i.exec(given.trim());
  if (!size) throw new UsageError(`--viewport takes a width and a height such as 390x844, not ${JSON.stringify(given)}.`);
  return { viewport_width: Number(size[1]), viewport_height: Number(size[2]) };
}

function numberOf(what: string, given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  const value = Number(given);
  if (given.trim() === "" || !Number.isFinite(value)) throw new UsageError(`${what} takes a number, not ${JSON.stringify(given)}.`);
  return value;
}

/** JSON given as an argument, or with `-` on standard input, which spares it the quoting rules of a shell. */
async function json(given: string, io: StepIo): Promise<unknown> {
  const text = given === "-" ? await io.stdin() : given;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError(`This is not JSON: ${err instanceof Error ? err.message : String(err)}. Put it in single quotes, or give - and send it on standard input.`);
  }
}

/** Without the entries that were not given. */
function given(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

// ── what a command prints ───────────────────────────────────────────

/** What a tool says when the call, or the machine, is at fault and not the page. */
const NOT_THE_PAGE = /was not run: its arguments|failed: (?:Invalid arguments|steps\[)|^unknown tool: |is turned off in this server|browser(?: \([^)]*\))? is not installed|The browser cannot start/;

const AS_COMMANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/`offline: false`/, `pixelcheck call see '{"session":"<session>","url":"<url>","offline":false}'`],
  [/\bPass a new `session` name with both\b/, "pixelcheck open <url> --site <site> --profile <name> --session <new name>"],
  [/\bneeds a browser of its own\b/, `pixelcheck call act '{"url":"<url>","steps":[…]}'`],
  [/\bPass url\b/, "pixelcheck open <url>"],
];

/** What the tools say to a caller with a server to restart, for one at a shell. The settings are in settings-text.ts. */
const AT_A_SHELL: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bCall the doctor tool with fix: true(?: \(or run `pixelcheck install` in a terminal\)|, or run `pixelcheck install` in a terminal)?/g, "Run `pixelcheck install`"],
  [/\bCall the doctor tool\b/g, "Run `pixelcheck doctor`"],
  [/\bcall the doctor tool\b/g, "run `pixelcheck doctor`"],
  [/\bwhere PixelCheck runs \(for MCP, the server's env in the client config\)/g, "in the environment or the project's .env file"],
  [/ and restart PixelCheck\b/g, ""],
];
/** The same for arguments that a command has as options. */
const AS_OPTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\badd a wait_for step first\b/g, "run `pixelcheck wait <selector>` first"],
  [/\bset wait_for to "domcontentloaded"/g, "pass --wait-for domcontentloaded"],
  [/\bwith state: "attached"/g, "with --state attached"],
  [/\b([Rr]aise|larger) timeout_ms\b/g, "$1 --timeout"],
  [/\bpass network_profile: "none"/g, "open the page without --persona"],
  [/\bretry with headless: true/g, "retry without --headed"],
  [/\bPass full_page: false\b/g, "Pass --no-full-page"],
];

/** `reply` as someone at a shell has to read it. The text of the page in a result stays as it is. */
function atAShell([first = "", ...notes]: string[], { written }: Pick<Step, "written">): { texts: string[]; result: unknown; ours: string[] } {
  const worded = (text: string): string => [...AT_A_SHELL, ...(written ? [] : AS_OPTIONS)].reduce((t, [from, to]) => t.replace(from, to), wordedForRun(text));
  const rest = notes.map(worded);
  let result: unknown;
  try {
    result = JSON.parse(first);
  } catch {
    return { texts: [worded(first), ...rest], result: null, ours: [worded(first), ...rest] };
  }
  const { error, steps } = (result ?? {}) as { error?: unknown; steps?: unknown };
  if (typeof error !== "string") return { texts: [first, ...rest], result, ours: rest };
  const told = { ...(result as object), error: worded(error) } as Record<string, unknown>;
  if (Array.isArray(steps)) told.steps = steps.map((step) => (typeof step?.error === "string" ? { ...step, error: worded(step.error) } : step));
  return { texts: [JSON.stringify(told), ...rest], result: told, ours: [worded(error), ...rest] };
}

export function exitCodeOf(reply: ToolResult<ToolContent>): 0 | 1 | 2 {
  if (!reply.isError) return 0;
  return reply.content.some((block) => block.type === "text" && NOT_THE_PAGE.test(block.text)) ? 2 : 1;
}

function printReply(reply: ToolResult<ToolContent>, step: Step, notices: string[], asJson: boolean, io: StepIo): number {
  const exit = exitCodeOf(reply);
  const blocks = reply.content.map((block) => (block.type === "text" ? block.text : "An image was left out. It is in the file the reply names."));
  const { texts, result, ours } = atAShell(blocks, step);
  // What the tools say to a caller that passes arguments.
  const command = reply.isError && AS_COMMANDS.find(([said]) => ours.some((text) => said.test(text)))?.[1];
  if (command) texts.push(`As a command: ${command.replace("<session>", () => String(step.args.session ?? "default"))}`);
  if (!asJson) {
    io.out([...notices, ...texts].join("\n"));
    return exit;
  }
  if (result !== null) texts.shift();
  io.out(JSON.stringify({ ok: exit === 0, exit_code: exit, result, notes: [...notices, ...texts] }));
  return exit;
}

function printText(text: string, exit: number, asJson: boolean, io: StepIo, code?: string): number {
  if (asJson) io.out(JSON.stringify({ ok: exit === 0, exit_code: exit, result: null, ...(code ? { error_code: code } : {}), notes: [text] }));
  else (exit === 0 ? io.out : io.err)(code ? `${code}: ${text}` : text);
  return exit;
}

/** Do one step and return the exit code. */
export async function runStep(make: () => Step | Promise<Step>, asJson: boolean, io: StepIo): Promise<number> {
  try {
    const step = await make();
    const place = daemonPlace();
    // The settings of a project are the same in each of its folders.
    if (place.root !== path.resolve(io.cwd)) loadProjectEnvFile(path.join(place.root, ".env"));
    const { reply, lost } = await callDaemon(place, step.tool, step.args, { start: step.without === "open one" });
    if (reply) return printReply(reply, step, lost ? ["The background program that kept the browser had crashed or been killed; this is a new browser."] : [], asJson, io);
    const { say, exit } = step.without as Exclude<Step["without"], string>;
    if (lost && exit !== 0) return printText(LOST, exit, asJson, io);
    // The page may well be open, only not from here.
    const others = await otherProjects(place);
    const elsewhere = `Each project has browsers of its own, and this is ${place.root}. PixelCheck also runs for ${others.join(", ")}: for a page opened there, give the command there.`;
    return printText(others.length > 0 ? `${say}\n${elsewhere}` : say, exit, asJson, io);
  } catch (err) {
    if (err instanceof UsageError) return printText(err.message, 2, asJson, io);
    if (err instanceof DaemonError) return printText(err.message, 2, asJson, io, err.code);
    throw err;
  }
}

// ── the commands ────────────────────────────────────────────────────

interface Common {
  session: string;
  json?: boolean;
  timeout?: string;
}

const ELEMENT = `Its number in the last list (e8), its role and name ('button "Save"'), or a CSS selector`;

/**
 * Add the commands to `program`. Each leaves its exit code in
 * `process.exitCode` and lets the process end by itself: on Windows
 * `process.exit()` cuts off what a pipe has not taken yet.
 */
export function addStepCommands(program: Command, io: StepIo): void {
  const add = (name: string, description: string): Command =>
    program
      .command(name)
      .description(description)
      .addOption(new Option("--session <name>", "The browser to use, when several are open").env("PIXELCHECK_SESSION").default("default"))
      .option("--json", "Print one line of JSON: ok, exit_code, result, notes")
      // A wrong command is not a page that did not do as it should.
      .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2));

  /** The action of a command, which is one call: `make` gets the command's arguments, then its options. */
  const call =
    <A extends unknown[], O extends Common>(make: (...given: [...A, O]) => Step | Promise<Step>) =>
    async (...all: unknown[]): Promise<void> => {
      const options = all.at(-2) as O;
      process.exitCode = await runStep(() => make(...(all.slice(0, -1) as [...A, O])), options.json === true, io);
    };

  /** A step of `act` on the page that is open. */
  const act = ({ session, timeout }: Common, step: Record<string, unknown>): Step => ({
    tool: "act",
    args: given({ session, steps: [given(step)], timeout_ms: numberOf("--timeout", timeout) }),
    without: NO_PAGE,
  });
  const LIMIT = ["--timeout <ms>", "How long to wait for the page to allow it (default: 30000)"] as const;
  const dialog = (command: Command): Command =>
    command
      .addOption(new Option("--on-dialog <answer>", "The answer to an alert, confirm or prompt it opens (default: dismiss)").choices(["accept", "dismiss"]))
      .option("--prompt-text <text>", "What to enter in a prompt; with --on-dialog accept");
  interface Dialog extends Common {
    onDialog?: string;
    promptText?: string;
  }
  const answered = ({ onDialog, promptText }: Dialog): Record<string, unknown> => ({ on_dialog: onDialog, prompt_text: promptText });

  interface Look extends Common {
    goal?: string;
    fullPage?: boolean;
    waitFor?: string;
    refs: boolean;
  }
  const look = (command: Command): Command =>
    command
      .option("--wait-for <what>", "What to wait for before looking: load, domcontentloaded, networkidle or a CSS selector")
      .option("--goal <question>", "A question about the page, for you to answer from the screenshot")
      // The default, so the help leaves it out. Declared before the other, which would else set it in every call.
      .addOption(new Option("--full-page").hideHelp())
      .option("--no-full-page", "A screenshot of only the part in view, not of the whole page")
      .option("--no-refs", "Without the numbered list of controls")
      .option(...LIMIT);
  const looking = ({ session, goal, fullPage, waitFor, refs, timeout }: Look): Record<string, unknown> => ({
    session,
    refs,
    goal,
    full_page: fullPage,
    wait_for: waitFor,
    timeout_ms: numberOf("--timeout", timeout),
  });

  interface Open extends Look {
    headed?: boolean;
    browser?: string;
    profile?: string;
    site?: string[];
    persona?: string;
    locale?: string;
    timezone?: string;
    viewport?: string;
  }
  look(add("open", "Open a page in a browser that stays open for the next commands, and look at it: its summary, a numbered list of its controls and a screenshot file"))
    .argument("<url>", "The address, such as http://localhost:3000/login")
    .option("--headed", "With a window you can see. Needs `pixelcheck install --headed`")
    .addOption(new Option("--browser <name>", "The browser (default: chromium)").choices([...BROWSER_NAMES]))
    .option("--viewport <size>", "The size of the page, such as 390x844. It stays that size until the browser is closed or another is given")
    .option("--persona <id>", "Look as this persona does: its screen, language, time zone and network")
    .option("--locale <locale>", "The language, such as vi-VN")
    .option("--timezone <zone>", "The time zone, such as Asia/Tokyo")
    .option("--site <site...>", "The only sites its pages may go to, such as localhost:3000 or *.example.com")
    .option("--profile <name>", "Keep the sign-ins under this name for later browsers. Needs --site. Test accounts only")
    .action(
      call((url: string, o: Open) => ({
        tool: "see",
        args: given({
          url,
          ...looking(o),
          headless: o.headed ? false : undefined,
          browser: o.browser,
          persona: o.persona,
          locale: o.locale,
          timezone: o.timezone,
          sites: o.site,
          profile: o.profile,
          ...(o.viewport === undefined ? {} : viewport(o.viewport)),
        }),
        without: "open one",
      })),
    );

  look(add("see", "Look at the page that is open now: its summary, a new numbered list of its controls and a screenshot file"))
    .option("--zoom <element>", `A close-up of an element instead, to read small text. ${ELEMENT}`)
    .action(
      call((o: Look & { zoom?: string }) => ({
        tool: "see",
        args: given({ ...looking(o), ...(o.zoom === undefined ? {} : { zoom: element(o.zoom), refs: undefined }) }),
        without: NO_PAGE,
      })),
    );

  dialog(add("click", "Click an element"))
    .argument("<element>", ELEMENT)
    .option(...LIMIT)
    .action(call((on: string, o: Dialog) => act(o, { type: "click", ...element(on), ...answered(o) })));

  add("fill", "Put text into a field, in place of what is in it")
    .argument("<element>", ELEMENT)
    .argument("[text]", 'The text; "" empties the field')
    .option("--secret <name>", "In place of a text: the password your user added with `pixelcheck secret add`. You are not shown it. Needs a browser opened with --profile")
    .option("--username", "With --secret: the user name that is kept with the password")
    .option(...LIMIT)
    .action(
      call((on: string, value: string | undefined, o: Common & { secret?: string; username?: boolean }) => {
        if ((value === undefined) === (o.secret === undefined)) throw new UsageError("fill takes a text, or --secret <name>.");
        if (o.username && o.secret === undefined) throw new UsageError("--username goes with --secret <name>.");
        if (o.secret === undefined) return act(o, { type: "fill", ...element(on), value });
        return act(o, { type: "fill_secret", ...element(on), secret: o.secret, field: o.username ? "username" : "password" });
      }),
    );

  add("select", "Choose an option of a select element by its text")
    .argument("<element>", ELEMENT)
    .argument("<option...>", "The text of the option, or of several")
    .option(...LIMIT)
    .action(call((on: string, labels: string[], o: Common) => act(o, { type: "select", ...element(on), label: labels.length === 1 ? labels[0] : labels })));

  dialog(add("press", "Press a key, on the page or in an element"))
    .argument("<key>", "Such as Enter, Tab, Escape or Control+A")
    .argument("[element]", ELEMENT)
    .option(...LIMIT)
    .action(call((key: string, on: string | undefined, o: Dialog) => act(o, { type: "press", key, ...(on === undefined ? {} : element(on)), ...answered(o) })));

  add("hover", "Move the mouse over an element")
    .argument("<element>", ELEMENT)
    .option(...LIMIT)
    .action(call((on: string, o: Common) => act(o, { type: "hover", ...element(on) })));

  add("upload", "Give files to a file field")
    .argument("<element>", ELEMENT)
    .argument("<file...>", "Files in the project")
    .option(...LIMIT)
    .action(call((on: string, files: string[], o: Common) => act(o, { type: "upload", ...element(on), files: files.map((file) => path.resolve(io.cwd, file)) })));

  add("scroll", "Scroll the page, or to an element")
    .argument("[element]", ELEMENT)
    .option("--by <pixels>", "How far; a negative number goes up")
    .option("--to-bottom", "To the bottom")
    .action(
      call((on: string | undefined, o: Common & { by?: string; toBottom?: boolean }) =>
        act(o, { type: "scroll", ...(on === undefined ? {} : element(on)), delta_y: numberOf("--by", o.by), to_bottom: o.toBottom }),
      ),
    );

  add("wait", "Wait for an element, or a number of milliseconds")
    .argument("<what>", "A CSS selector, or milliseconds such as 500")
    .addOption(new Option("--state <state>", "What the element has to be (default: visible)").choices(["visible", "attached", "hidden"]))
    .option(...LIMIT)
    .action(
      call((what: string, o: Common & { state?: string }) => {
        if (/^\d+$/.test(what)) return act(o, { type: "wait", ms: Number(what) });
        if (element(what).selector === undefined) throw new UsageError("wait takes a CSS selector, or milliseconds.");
        return act(o, { type: "wait_for", selector: what, state: o.state });
      }),
    );

  add("back", "Go back to the page before")
    .option(...LIMIT)
    .action(call((o: Common) => act(o, { type: "back" })));

  add("tab", "List the tabs, or go on in another")
    .argument("[number]", "The tab to go on in, from 0")
    .option("--close", "Close it instead; without a number the one in use")
    .action(
      call((index: string | undefined, o: Common & { close?: boolean }) =>
        act(o, { type: "tab", do: o.close ? "close" : index === undefined ? "list" : "switch", index: numberOf("tab", index) }),
      ),
    );

  add("act", "Do several steps in one go")
    .argument("<steps>", `A JSON array such as '[{"type":"fill","ref":"e2","value":"Riga"},{"type":"press","key":"Enter"}]', or - to read it from standard input. The steps are those of the tool act: pixelcheck tools act`)
    .option("--url <url>", "The address to open first")
    .option(...LIMIT)
    .action(
      call(async (steps: string, o: Common & { url?: string }) => ({
        tool: "act",
        args: given({ session: o.session, url: o.url, steps: await json(steps, io), timeout_ms: numberOf("--timeout", o.timeout) }),
        written: true,
        without: o.url === undefined ? NO_PAGE : "open one",
      })),
    );

  add("sessions", "List the browsers that are open").action(
    call<[], Common>(() => ({ tool: "session", args: { action: "list" }, without: { say: "No browser is open.", exit: 0 } })),
  );

  add("close", "Close the browser")
    .option("--all", "Close every browser these commands have opened, in all projects, and end the background programs")
    .action(async (o: Common & { all?: boolean }) => {
      if (o.all) {
        const { closed, unsure } = await stopDaemons();
        const said = [
          ...(closed.length > 0 ? [`Closed the browsers of ${closed.join(", ")}.`] : []),
          ...(unsure.length > 0 ? [`The background program of ${unsure.join(", ")} did not answer, and whether it still runs could not be told, so it was left alone. Run this command again.`] : []),
        ];
        process.exitCode = printText(said.join(" ") || "No browser is open.", unsure.length > 0 ? 1 : 0, o.json === true, io);
        return;
      }
      const step: Step = { tool: "session", args: { action: "close", session: o.session }, without: { say: "No browser is open.", exit: 0 } };
      process.exitCode = await runStep(() => step, o.json === true, io);
    });

  add("call", "Call any of the MCP server's tools, such as judge, compare, diagnose, run_tests or job_status")
    .argument("<tool>", "Its name. `pixelcheck tools` lists them")
    .argument("[arguments]", "A JSON object, or - to read it from standard input. Relative paths in it count from the project's folder", "{}")
    .action(
      call<[string, string], Common>(async (tool, args) => {
        const object = await json(args, io);
        if (object === null || typeof object !== "object" || Array.isArray(object)) throw new UsageError(`The arguments of a tool are a JSON object, such as '{"url":"http://localhost:3000"}'.`);
        return { tool, args: object as Record<string, unknown>, written: true, without: "open one" };
      }),
    );

  program
    .command("tools")
    .description("List the tools `call` can call, or show what one of them takes")
    .argument("[tool]", "Its name")
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
    .action(async (name: string | undefined) => {
      const { buildDefaultRegistry } = await import("../mcp/server.js");
      const tools = buildDefaultRegistry().list();
      const one = tools.find((tool) => tool.name === name);
      if (one) io.out(`${one.description}\n\n${JSON.stringify(one.inputSchema, null, 2)}`);
      else if (name === undefined) io.out(tools.map((tool) => `${tool.name}: ${tool.description.split(/(?<=\.) /)[0]}`).join("\n"));
      else io.err(`There is no tool ${JSON.stringify(name)}. The tools are: ${tools.map((tool) => tool.name).join(", ")}.`);
      process.exitCode = one || name === undefined ? 0 : 2;
    });

  program
    .command("skills")
    .description("What an assistant has to know to use these commands")
    .command("get")
    .description("Print the guide of the installed version")
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
    .action(async () => {
      const { stepGuide } = await import("./step-guide.js");
      io.out(stepGuide());
    });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf-8");
}

/** The terminal this process was started in. */
export function terminalIo(): StepIo {
  return {
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    stdin: readStdin,
    cwd: process.cwd(),
  };
}
