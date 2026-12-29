/**
 * The steps of an `act` call as a Playwright test.
 *
 * Written from the steps the caller gave, with what was seen while they
 * ran: how many elements a selector matched, which fields are secret, which
 * dialogs and tabs opened. Every step is in the test, as code or, when no
 * code can repeat it, as a comment in a test that is marked `fixme`. The two
 * checks at the end are the only ones added.
 *
 * A step runs Playwright's own calls (src/core/primitives/act.ts,
 * page-operations.ts), and the code here makes the same ones.
 */
import * as path from "node:path";

import { contentTypeOf, type MockRule } from "../mocks.js";
import type { SeenDialog } from "../dialogs.js";
import type { SelectorStep } from "../primitives/act.js";
import type { WaitFor } from "../primitives/see.js";
import { inWords, type FoundElement } from "../refs/target.js";
import { REDACTED, redactUrl } from "../url-redaction.js";
import { isSecretField, isSecretName, nameInSelector, quoted, TestSecrets, type CodeText, type FieldFacts, type TestVariable } from "./redact-values.js";
import { objectCode, patternOf, stringCode } from "./source-text.js";

export { NotWritableError } from "./redact-values.js";

/** What was seen while a step ran. */
export interface StepFacts {
  /** How many elements each of its selectors matched; left out when that is not known. */
  matched?: Array<number | undefined>;
  /** Its elements that were named by number or by role and name, in the same order. */
  found?: ReadonlyArray<FoundElement | undefined>;
  /** Set when a click on a checkbox went to its label: the page hides the box itself. */
  onLabel?: boolean;
  /** The field a `fill` or `press` typed into; left out when it could not be looked at. */
  field?: FieldFacts;
  /** What a `fill_secret` typed: the step itself does not say it. */
  typed?: string;
  /** Set when an `upload` clicked a button that asked for files. */
  chooser?: boolean;
  dialogs?: SeenDialog[];
  /** The tab it worked in, by number: 0 is the first. */
  tab: number;
  /** The tabs that opened during it. */
  opened: number[];
  /** The tab a `tab` step closed. */
  closed?: number;
  /** The tab the next step works in. */
  next: number;
}

/** A heading of the last page, as a test finds it. */
export interface HeadingFact {
  name: string;
  /** The source of a pattern to use in place of the name, part of which changes. */
  pattern?: string;
  /** Another heading contains the name. */
  exact?: boolean;
  /** Another heading has the name too. */
  first?: boolean;
}

export interface RecordedRun {
  /** The title of the test. */
  name: string;
  /** The address the call opened; left out when a `goto` step opens the first page. */
  url?: string;
  waitFor?: WaitFor;
  /** Taken offline once the page had loaded. */
  offline?: boolean;
  steps: readonly SelectorStep[];
  /** One for each step. */
  facts: readonly StepFacts[];
  rules: readonly MockRule[];
  /** Those of the browser that are not PixelCheck's defaults. */
  settings?: { viewport?: { width: number; height: number }; locale?: string; timezoneId?: string; userAgent?: string };
  /** The name of the slow network the pages were loaded on. */
  networkProfile?: string;
  /** The browser it ran in, when that was not Chromium. */
  browser?: string;
  /** The project folder: files are named from there, as a test run finds them. */
  project: string;
  projectSecrets: readonly string[];
  /** The last page: its address, and headings to tell it by, the best one first. */
  end: { url: string; headings: readonly HeadingFact[] };
  durationMs: number;
}

export interface GeneratedTest {
  code: string;
  env: readonly TestVariable[];
  /** Why the test is marked `fixme`; empty when it runs. */
  fixme: string[];
  /** What else to know about it. */
  notes: string[];
}

/** A run that took this long gets more than Playwright's 30 s for a test. */
const LONG_RUN_MS = 12_000;
/** Moves of the pointer while dragging, as an act step makes them. */
const DRAG_STEPS = 10;

type Entries = Array<readonly [string, string]>;

/** Write the test. Throws a {@link NotWritableError} when a secret would be in it. */
export function playwrightTest(run: RecordedRun): GeneratedTest {
  return new TestWriter(run).write();
}

class TestWriter {
  private readonly secrets: TestSecrets;
  private readonly lines: string[] = [];
  private readonly fixme: string[] = [];
  private readonly notes: string[] = [];
  /** What came from the run, for the search for secrets. */
  private readonly texts: CodeText[] = [];
  /** The variable each tab is in. */
  private readonly tabs = new Map<number, string>([[0, "page"]]);
  /** Fields that hold a secret, by the variable of their page. */
  private readonly secretFields: Array<{ page: string; code: string }> = [];
  private readonly severalTabs: boolean;
  private readonly switchesOffline: boolean;
  private usesContext = false;
  private usesDialogType = false;
  private made = 0;

  constructor(private readonly run: RecordedRun) {
    this.secrets = new TestSecrets(run.projectSecrets);
    this.severalTabs = run.facts.some((f) => f.opened.length > 0 || f.next !== 0 || f.tab !== 0);
    this.switchesOffline = run.offline === true || run.steps.some((s) => s.type === "offline");
    this.findSecrets();
  }

  /** What the variables are for has to be known before the first line: a password can be the user name typed before it. */
  private findSecrets(): void {
    const { url, steps, facts } = this.run;
    if (url !== undefined) this.secrets.addFrom(url, START);
    steps.forEach((step, i) => {
      const what = `steps[${i}]`;
      if (step.type === "goto") this.secrets.addFrom(step.url, addressOf(what));
      if (step.type === "fill" && isSecretField(facts[i]!.field)) this.secrets.add(step.value, calledIn(step.selector, facts[i]!), typedBy(what, step.selector, facts[i]!));
      if (step.type === "fill_secret") this.secrets.add(facts[i]!.typed ?? "", calledIn(step.selector, facts[i]!), typedBy(what, step.selector, facts[i]!));
      if (step.prompt_text !== undefined && this.promptIsSecret(facts[i]!)) this.secrets.add(step.prompt_text, "prompt", promptOf(what));
    });
  }

  private promptIsSecret({ dialogs = [] }: StepFacts): boolean {
    return dialogs.some((d) => d.type === "prompt" && (d.message === undefined || isSecretName(d.message)));
  }

  write(): GeneratedTest {
    const { run } = this;
    this.text("the test's name", run.name);
    this.simulation();
    if (run.url !== undefined) this.open("page", run.url, run.waitFor, undefined, START);
    if (run.offline) this.setOffline(true);
    run.steps.forEach((step, i) => this.step(step, run.facts[i]!, `steps[${i}]`));
    this.checks();

    const fixtures = this.usesContext ? "{ page, context }" : "{ page }";
    const env = this.secrets.variables;
    const code = [
      `import { test, expect${this.usesDialogType ? ", type Dialog" : ""} } from "@playwright/test";`,
      "",
      ...this.settings(),
      ...(env.length > 0 ? [`// Set before running: ${env.map((v) => v.name).join(", ")}`] : []),
      ...this.fixme.map((why) => `// To finish: ${why}`),
      `${this.fixme.length > 0 ? "test.fixme" : "test"}(${stringCode(run.name)}, async (${fixtures}) => {`,
      ...this.lines.map((line) => (line === "" ? "" : `  ${line}`)),
      "});",
      "",
    ].join("\n");
    this.secrets.checkCode(code, this.texts);
    return { code, env, fixme: this.fixme, notes: this.notes };
  }

  /** `text` as a string, noted as one that came from the run. */
  private text(what: string, text: string, place?: boolean): string {
    this.texts.push({ what, text, place });
    return stringCode(text);
  }

  private comment(text: string): void {
    this.lines.push(`// ${text}`);
  }

  private settings(): string[] {
    const { settings = {}, rules, networkProfile, browser } = this.run;
    const { viewport, ...texts } = settings;
    const use: Entries = [
      ...(viewport ? [["viewport", `{ width: ${viewport.width}, height: ${viewport.height} }`] as const] : []),
      ...Object.entries(texts).flatMap(([name, value]) => (value === undefined ? [] : [[name, stringCode(value)] as const])),
      // As while there are rules: what a service worker answers, no rule sees.
      ...(rules.length > 0 ? [["serviceWorkers", '"block"'] as const] : []),
    ];
    if (networkProfile !== undefined) this.notes.push(`The pages were loaded at the speed of ${networkProfile}; the test loads them at full speed.`);
    if (browser !== undefined) this.notes.push(`The steps ran in ${browser}; the test runs in the browsers of the project's Playwright config.`);
    return use.length > 0 ? ["test.use({", ...use.map(([name, code]) => `  ${name}: ${code},`), "});", ""] : [];
  }

  // ── Rules ─────────────────────────────────────────────────────────────

  private simulation(): void {
    const { rules, durationMs } = this.run;
    // Twice the time the run took, in half minutes.
    if (durationMs > LONG_RUN_MS) this.lines.push(`test.setTimeout(${Math.ceil((durationMs * 2) / 30_000) * 30_000});`);
    if (rules.length > 0 && this.switchesOffline) this.lines.push("let offline = false;");
    const target = rules.length > 0 && this.severalTabs ? this.context() : "page";
    // Playwright asks the rule that was added last first.
    [...rules].reverse().forEach((rule, i) => this.rule(target, rule, `mocks[${rules.length - 1 - i}]`));
  }

  private rule(target: string, rule: MockRule, what: string): void {
    const before = [
      ...(rule.method === undefined ? [] : [`if (route.request().method() !== ${stringCode(rule.method.toUpperCase())}) return route.fallback();`]),
      // The browser's own switch does not stop a rule.
      ...(this.switchesOffline ? ['if (offline) return route.abort("internetdisconnected");'] : []),
      ...(rule.delay_ms ? [`await new Promise((resolve) => setTimeout(resolve, ${rule.delay_ms}));`] : []),
    ];
    const answer = rule.fail ? 'route.abort("connectionfailed")' : `route.fulfill(${objectCode(this.response(rule, what))})`;
    const start = `await ${target}.route(${this.text(`the address of ${what}`, rule.url)}, `;
    if (before.length === 0) this.lines.push(`${start}(route) => ${answer});`);
    else this.lines.push(`${start}async (route) => {`, ...before.map((line) => `  ${line}`), `  return ${answer};`, "});");
  }

  private response(rule: MockRule, what: string): Entries {
    const headers = Object.entries(rule.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const);
    const type = headers.filter(([name]) => name === "content-type").at(-1)?.[1] ?? contentTypeOf(rule);
    const others = headers.filter(([name]) => name !== "content-type");
    return [
      ...(rule.status === undefined ? [] : [["status", String(rule.status)] as const]),
      ...(others.length === 0 ? [] : [["headers", objectCode(others.map(([name, value]) => [name, this.named(name, value, what)]))] as const]),
      ...(type === undefined ? [] : [["contentType", stringCode(type)] as const]),
      ...(rule.json === undefined ? [] : [["json", this.data(rule.json, what)] as const]),
      ...(rule.body === undefined ? [] : [["body", this.text(`the answer of ${what}`, rule.body)] as const]),
      ...(rule.body_file === undefined ? [] : [["path", this.file(rule.body_file, what)] as const]),
    ];
  }

  /** A value made up for an answer: a variable when its name is that of a secret. */
  private named(name: string, value: string, what: string): string {
    if (this.secrets.isNamedSecret(name, value)) return this.secrets.variable(value, name, `${quoted(name)} in the answer of ${what}`);
    return this.text(`the answer of ${what}`, value);
  }

  private data(value: unknown, what: string, name = ""): string {
    if (typeof value === "string") return this.named(name, value, what);
    if (Array.isArray(value)) return `[${value.map((v) => this.data(v, what, name)).join(", ")}]`;
    if (typeof value === "boolean" || Number.isFinite(value)) return String(value);
    if (value === null || typeof value !== "object") return "null";
    return objectCode(
      Object.entries(value).flatMap(([key, v]) => {
        if (v === undefined) return [];
        this.text(`the answer of ${what}`, key);
        return [[key, this.data(v, what, key)] as const];
      }),
    );
  }

  /** A file, from the project folder. */
  private file(given: string, what: string): string {
    return this.text(`the file of ${what}`, path.relative(this.run.project, path.resolve(this.run.project, given)).split(path.sep).join("/"));
  }

  // ── Steps ─────────────────────────────────────────────────────────────

  private context(): string {
    this.usesContext = true;
    return "context";
  }

  private open(page: string, url: string, waitFor: WaitFor | undefined, timeout: number | undefined, what: string): void {
    // An ordinary word in its path says nothing: /admin is there whatever the password is.
    const shown = redactUrl(url).replaceAll(REDACTED, "");
    this.texts.push({ what, text: shown, place: true }, { what, text: /[?#].*/s.exec(shown)?.[0] ?? "" });
    const waitUntil = typeof waitFor === "string" && waitFor !== "load" ? waitFor : undefined;
    const options = this.options([...(waitUntil === undefined ? [] : [["waitUntil", stringCode(waitUntil)] as const])], timeout);
    this.lines.push(`await ${page}.goto(${this.secrets.address(url, what)}${options === "" ? "" : `, ${options}`});`);
    if (typeof waitFor === "object") this.lines.push(`await ${page}.locator(${this.text(what, waitFor.selector, true)}).first().waitFor(${this.options([], timeout)});`);
  }

  private options(entries: Entries, timeout: number | undefined): string {
    const all = timeout === undefined ? entries : [...entries, ["timeout", String(timeout)] as const];
    return all.length === 0 ? "" : objectCode(all);
  }

  private setOffline(offline: boolean): void {
    if (this.run.rules.length > 0) this.lines.push(`offline = ${offline};`);
    this.lines.push(`await ${this.context()}.setOffline(${offline});`);
  }

  private step(step: SelectorStep, facts: StepFacts, what: string): void {
    const page = this.tab(facts.tab, what);
    const [opened, ...more] = facts.opened;
    const opening = opened === undefined || more.length > 0 ? undefined : `opening${++this.made}`;
    if (opening) this.lines.push(`const ${opening} = ${this.context()}.waitForEvent("page");`);
    const answered = this.dialogs(step, facts, page, what);
    this.action(step, facts, page, what);
    if (answered) this.lines.push(answered);
    if (opening) {
      const name = this.newTab(opened!);
      this.lines.push(`const ${name} = await ${opening};`);
    } else if (more.length > 0) {
      this.fixme.push(`${what} opened ${facts.opened.length} tabs at once, and which is which cannot be told: name the right one for each.`);
      for (const tab of facts.opened) this.lines.push(`const ${this.newTab(tab)} = ${this.context()}.pages()[${tab}]!;`);
    }
    if (step.type === "tab" && step.do === "switch") this.lines.push(`await ${this.tab(facts.next, what)}.bringToFront();`);
  }

  private newTab(tab: number): string {
    const name = `page${this.tabs.size + 1}`;
    this.tabs.set(tab, name);
    return name;
  }

  /** The variable of a tab. One that was there before the run is not in the test. */
  private tab(tab: number, what: string): string {
    const known = this.tabs.get(tab);
    if (known !== undefined) return known;
    this.fixme.push(`${what} worked in a tab that was open before the steps began: open it here.`);
    const name = this.newTab(tab);
    this.lines.push(`const ${name} = await ${this.context()}.newPage();`);
    return name;
  }

  /** Answer the dialogs of a step as it says. Returns the line that ends that, when there is one. */
  private dialogs(step: SelectorStep, facts: StepFacts, page: string, what: string): string | undefined {
    // Without a word about them, Playwright answers dialogs as the run did.
    if (step.on_dialog === undefined) return undefined;
    const { dialogs = [] } = facts;
    if (dialogs.length === 0) {
      this.comment(`The next step was to ${step.on_dialog} a dialog; no dialog opened.`);
      return undefined;
    }
    const accept = step.on_dialog === "accept";
    const entered = accept && dialogs.some((d) => d.type === "prompt") ? this.promptText(step, facts, what) : "";
    const answer = `dialog.${accept ? `accept(${entered})` : "dismiss()"}`;
    // The dialog of another tab is not the page's.
    const target = this.severalTabs ? this.context() : page;
    if (dialogs.length === 1) {
      this.lines.push(`${target}.once("dialog", (dialog) => ${answer});`);
      return undefined;
    }
    const name = `answer${++this.made}`;
    this.usesDialogType = true;
    this.lines.push(`const ${name} = (dialog: Dialog) => ${answer};`, `${target}.on("dialog", ${name});`);
    return `${target}.off("dialog", ${name});`;
  }

  private promptText(step: SelectorStep, facts: StepFacts, what: string): string {
    const { prompt_text: text } = step;
    // Accepting without a text would leave it empty.
    if (text === undefined) return "dialog.defaultValue()";
    const say = promptOf(what);
    if (this.promptIsSecret(facts)) return this.secrets.variable(text, "prompt", say);
    this.texts.push({ what: say, text: this.secrets.isIn(text) ? "" : text });
    return this.secrets.text(text, "prompt", say);
  }

  /** The element a step works on: the first one when there may be several. */
  private element(page: string, selector: string, facts: StepFacts, what: string, nth = 0): string {
    const found = facts.found?.[nth];
    if (found) return this.foundElement(page, found, what);
    const matched = facts.matched?.[nth];
    if (matched !== undefined && matched > 1) {
      this.comment(`${quoted(selector)} matched ${matched} elements; the first one is used, as in the run this test was made from.`);
    }
    return `${page}.locator(${this.text(`the selector of ${what}`, selector, true)})${matched === 1 ? "" : ".first()"}`;
  }

  /** One that was named by its number, or by role and name: as it can be found again. */
  private foundElement(page: string, found: FoundElement, what: string): string {
    // What a page calls an element can hold a secret, too.
    if (typeof found.code === "string" && !this.secrets.isIn(found.code, true)) {
      this.texts.push({ what: `the element of ${what}`, text: found.code, place: true });
      return `${page}.${found.code}`;
    }
    const role = stringCode(found.role);
    this.fixme.push(`${what} worked on a ${/^[a-z]+$/.test(found.role) ? found.role : role} that no code could be written for: name it.`);
    return `${page}.locator("TODO")`;
  }

  private action(step: SelectorStep, facts: StepFacts, page: string, what: string): void {
    const timeout = "timeout_ms" in step ? step.timeout_ms : undefined;
    const element = (selector: string, nth?: number): string => this.element(page, selector, facts, what, nth);
    const call = (target: string, method: string, args: string[] = [], options: Entries = []): void => {
      const given = this.options(options, timeout);
      this.lines.push(`await ${target}.${method}(${[...args, ...(given === "" ? [] : [given])].join(", ")});`);
    };
    switch (step.type) {
      case "goto":
        return this.open(page, step.url, step.wait_for, timeout, addressOf(what));
      case "click":
        if (!facts.onLabel) return call(element(step.selector), "click");
        this.comment("The page hides the box itself. The space key does what a click on its label does.");
        return call(element(step.selector), "press", ['"Space"']);
      case "hover":
        return call(element(step.selector), "hover");
      case "fill": {
        const field = element(step.selector);
        return call(field, "fill", [this.typed(step.value, step.selector, facts, page, field, typedBy(what, step.selector, facts))]);
      }
      case "fill_secret": {
        // Neither the value nor the name it has in the user's store.
        const field = element(step.selector);
        this.secretFields.push({ page, code: field });
        return call(field, "fill", [this.secrets.variable(facts.typed ?? "", calledIn(step.selector, facts), typedBy(what, step.selector, facts))]);
      }
      case "press": {
        // One character is typed; a named key, or one with a modifier, is not a value.
        const typed = [...step.key].length === 1 && facts.field !== undefined && isSecretField(facts.field);
        const say = `the key ${what} presses`;
        const key = typed ? this.secrets.variable(step.key, step.selector === undefined ? "key" : calledIn(step.selector, facts), say) : this.text(say, step.key);
        if (step.selector !== undefined) return call(element(step.selector), "press", [key]);
        this.lines.push(`await ${page}.keyboard.press(${key});`);
        return;
      }
      case "select": {
        const by = (["label", "value", "index"] as const).find((name) => step[name] !== undefined) ?? "label";
        const wanted = [step[by] ?? []].flat().map((v) => objectCode([[by, typeof v === "string" ? this.text(`the option of ${what}`, by === "label" ? v.replace(/\s+/g, " ").trim() : v) : String(v)]]));
        return call(element(step.selector), "selectOption", [Array.isArray(step[by]) ? `[${wanted.join(", ")}]` : (wanted[0] ?? "[]")]);
      }
      case "upload": {
        const files = step.files.map((f) => this.file(f, what));
        const given = files.length === 1 ? files[0]! : `[${files.join(", ")}]`;
        if (!facts.chooser) return call(element(step.selector), "setInputFiles", [given]);
        const asking = `asking${++this.made}`;
        const button = element(step.selector);
        this.lines.push(`const ${asking} = ${page}.waitForEvent("filechooser");`);
        call(button, "click");
        this.lines.push(`await (await ${asking}).setFiles(${given});`);
        return;
      }
      case "drag": {
        const from = element(step.from);
        return call(from, "dragTo", [element(step.to, 1)], [["steps", String(DRAG_STEPS)]]);
      }
      case "back":
        return call(page, "goBack");
      case "tab":
        if (step.do === "list") this.comment("A step listed the open tabs here; a test has nothing to do for it.");
        else if (step.do === "close") this.lines.push(`await ${this.tab(facts.closed ?? facts.tab, what)}.close();`);
        return;
      case "offline":
        return this.setOffline(step.offline ?? true);
      case "wait":
        this.lines.push(`await ${page}.waitForTimeout(${step.ms});`);
        return;
      case "wait_for":
        return call(element(step.selector), "waitFor", [], step.state === undefined || step.state === "visible" ? [] : [["state", stringCode(step.state)]]);
      case "scroll":
        if (step.to_bottom) this.lines.push(`await ${page}.evaluate(() => window.scrollTo(0, document.body.scrollHeight));`);
        else if (step.selector !== undefined) call(element(step.selector), "scrollIntoViewIfNeeded");
        else this.lines.push(`await ${page}.evaluate(() => window.scrollBy(0, ${step.delta_y ?? 0}));`);
        return;
      case "screenshot":
        return this.screenshot(step, page, what);
      case "act":
        return this.byHand(what, "did in plain words", step.instruction);
      case "note":
        return this.byHand(what, "asked a model about the page", step.goal);
    }
  }

  /** The code of a value typed into a field. */
  private typed(value: string, selector: string, facts: StepFacts, page: string, field: string, what: string): string {
    // Emptying a password field types no password.
    const secret = value !== "" && (isSecretField(facts.field) || this.secrets.isIn(value));
    if (!secret) return this.text(what, value);
    this.secretFields.push({ page, code: field });
    return this.secrets.variable(value, calledIn(selector, facts), what);
  }

  private screenshot(step: SelectorStep & { type: "screenshot" }, page: string, what: string): void {
    const mask = [...new Set(this.secretFields.filter((f) => f.page === page).map((f) => f.code))];
    const options = objectCode([
      ...((step.full_page ?? true) ? [["fullPage", "true"] as const] : []),
      ...(mask.length > 0 ? [["mask", `[${mask.join(", ")}]`] as const] : []),
    ]);
    const label = this.text(`the label of ${what}`, step.label ?? "screenshot");
    this.lines.push(`await test.info().attach(${label}, { body: await ${page}.screenshot(${options === "{}" ? "" : options}), contentType: "image/png" });`);
  }

  /** A step no code repeats. Its words are told unless they may hold a secret. */
  private byHand(what: string, did: string, words: string): void {
    const tellable = !isSecretName(words) && !this.secrets.isIn(words);
    if (tellable) this.texts.push({ what: `the words of ${what}`, text: words });
    this.comment(`TODO: ${what} ${did}${tellable ? `: ${quoted(words)}` : ""}. Write it as code.`);
    this.fixme.push(`${what} ${did}, which no code repeats.`);
  }

  // ── The two checks ────────────────────────────────────────────────────

  private checks(): void {
    const { end, facts } = this.run;
    const page = this.tab(facts.at(-1)?.next ?? 0, "the last step");
    this.lines.push(`await expect(${page}).toHaveURL(${this.addressPattern(end.url)});`);
    const heading = end.headings.find((h) => !this.secrets.isIn(h.name));
    if (!heading) {
      this.notes.push("The last page has no heading that can be checked, so the test checks only its address.");
      return;
    }
    const name = heading.pattern === undefined ? this.text("the heading of the last page", heading.name) : `/${heading.pattern}/`;
    const options = objectCode([["name", name], ...(heading.exact ? [["exact", "true"] as const] : [])]);
    this.lines.push(`await expect(${page}.getByRole("heading", ${options})${heading.first ? ".first()" : ""}).toBeVisible();`);
  }

  /** The path of the last address as a pattern; what differs from run to run is left open in it. */
  private addressPattern(address: string): string {
    const parts = /^https?:\/\/[^/]*(\/[^?#]*)(\?[^#]*)?(#.*)?$/i.exec(redactUrl(address));
    if (!parts) return this.text("the last address", address);
    const [, pathname, query, fragment] = parts as unknown as [string, string, string?, string?];
    const given = new Set(givenTexts(this.run).flatMap((text) => text.split(/[/?#&=]/)));
    const open = (segment: string): boolean => segment === REDACTED || (!given.has(segment) && (isMadeUp(segment) || this.secrets.isIn(segment)));
    const segments = (route: string): string =>
      route
        .split("/")
        .map((segment) => (open(segment) ? "[^/?#]+" : patternOf(segment)))
        .join("\\/");
    // An app that keeps its route after the `#`.
    const route = /^#(!?)(\/[^?]*)/.exec(fragment ?? "");
    if (route) return `/${segments(pathname)}(?:\\?[^#]*)?#${route[1]}${segments(route[2]!)}(?:\\?.*)?$/`;
    const end = query !== undefined || fragment !== undefined ? "(?:[?#].*)?$" : "$";
    // The path of a start page is in every address.
    return pathname === "/" ? `/^https?:\\/\\/[^/]+\\/${end}/` : `/${segments(pathname)}${end}/`;
  }
}

/** Where a secret was, in words. */
const START = "the address the test opens";
const addressOf = (step: string): string => `the address ${step} opens`;
const typedBy = (step: string, selector: string, { found }: StepFacts): string => `what ${step} types into ${found?.[0] ? inWords(found[0]) : quoted(selector)}`;
/** What the element of a step is called. */
const calledIn = (selector: string, { found }: StepFacts): string => (found?.[0] ? found[0].name || found[0].role : nameInSelector(selector));
const promptOf = (step: string): string => `what ${step} enters in a prompt`;

/** What the caller gave to go to or to type: a number in it is no made-up one. */
export function givenTexts({ url, steps }: Pick<RecordedRun, "url" | "steps">): string[] {
  return [url ?? "", ...steps.flatMap((s) => (s.type === "goto" ? [s.url] : s.type === "fill" ? [s.value] : []))];
}

/** Whether a part of a path is one a server makes up, such as the number of an order. */
function isMadeUp(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true;
  // An id: long, with several digits, and no word with a year after it.
  return /^[A-Za-z0-9_-]{8,}$/.test(segment) && (segment.match(/\d/g) ?? []).length >= 3 && !/^[a-z]+(?:-[a-z]+)*-\d{4}$/.test(segment);
}
