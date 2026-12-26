/**
 * What Playwright's recorder wrote, as a test of the project.
 *
 * The recorder writes down everything that is typed, passwords included. So
 * its code is taken apart, every text in it is looked at with the call it
 * is given to, and what was typed becomes an environment variable. A call or
 * a text that the recorder is not known to write is taken for something
 * typed, or refused: a later version of it must not bring a value past here.
 */
import { isSecretName, nameInSelector, NotWritableError, quoted, TestSecrets, type CodeText, type TestVariable } from "./redact-values.js";
import { stringCode } from "./source-text.js";

export interface RecordedTest {
  code: string;
  /** The environment variables the test reads. */
  env: readonly TestVariable[];
  notes: string[];
  /** How many actions were recorded, going to an address not counted. */
  actions: number;
}

export interface RecordingOptions {
  /** The title of the test. */
  name: string;
  /** Keep what was typed into a field whose name says it is an ordinary one. */
  keepValues?: boolean;
  /** Secrets of the environment and the project's `.env` files. */
  projectSecrets: readonly string[];
}

// ── The recorder's code, word by word ───────────────────────────────

interface Token {
  kind: "word" | "text" | "template" | "pattern" | "mark";
  /** The white space before it. */
  space: string;
  raw: string;
  /** What a text, a template or a pattern stands for. */
  value: string;
}

const TOKEN =
  /(\s*)(?:([A-Za-z_$][\w$]*|\d[\d.]*)|('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")|(`(?:[^`\\]|\\[^])*`)|(\/(?![/*])(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*)|(=>|[{}()[\],;:.=-]))/y;

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

function unescaped(body: string): string {
  return body.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([^]))/g, (_all, u: string | undefined, x: string | undefined, char: string) =>
    (u ?? x) === undefined ? (ESCAPES[char] ?? char) : String.fromCharCode(parseInt((u ?? x)!, 16)),
  );
}

const unknownCode = (): NotWritableError =>
  new NotWritableError("Playwright's recorder wrote something PixelCheck does not know, and it could hold what you typed.");

function tokensOf(source: string): Token[] {
  const tokens: Token[] = [];
  const text = source.trimEnd();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const found = TOKEN.exec(text);
    if (!found) throw unknownCode();
    const [, space = "", word, string, template, pattern, mark] = found;
    if (string !== undefined) tokens.push({ kind: "text", space, raw: string, value: unescaped(string.slice(1, -1)) });
    else if (template !== undefined) tokens.push({ kind: "template", space, raw: template, value: unescaped(template.slice(1, -1)) });
    else if (pattern !== undefined)
      tokens.push({ kind: "pattern", space, raw: pattern, value: pattern.slice(1, pattern.lastIndexOf("/")).replace(/\\([^])/g, "$1") });
    else tokens.push({ kind: word === undefined ? "mark" : "word", space, raw: (word ?? mark)!, value: "" });
  }
  return tokens;
}

const joined = (tokens: readonly Token[]): string => tokens.map((t) => t.raw).join(" ");

const HEAD = "import { test , expect } from '@playwright/test' ; test ( 'test' , async ( { page } ) => {";
const TAIL = "} ) ;";
const OPENS = new Set(["(", "{", "["]);
const CLOSES = new Set([")", "}", "]"]);

/** The statements of the recorded test, without the test around them. */
function statementsOf(source: string): Token[][] {
  const tokens = tokensOf(source);
  const head = HEAD.split(" ").length;
  const tail = TAIL.split(" ").length;
  if (joined(tokens.slice(0, head)) !== HEAD || joined(tokens.slice(-tail)) !== TAIL) throw unknownCode();
  const statements: Token[][] = [];
  let depth = 0;
  let current: Token[] = [];
  for (const token of tokens.slice(head, -tail)) {
    current.push(token);
    if (OPENS.has(token.raw)) depth++;
    else if (CLOSES.has(token.raw)) depth--;
    else if (token.raw === ";" && depth === 0) {
      statements.push(current);
      current = [];
    }
  }
  if (current.length > 0) throw unknownCode();
  return statements;
}

// ── What each text is ───────────────────────────────────────────────

/** A text of a statement and the call it is given to. */
interface Literal {
  token: Token;
  call: string;
  /** Where that call begins in the statement. */
  at: number;
  /** It is the first text of the call. */
  first: boolean;
}

function literalsOf(statement: readonly Token[]): Literal[] {
  const literals: Literal[] = [];
  const calls: Array<{ call: string; at: number; texts: number }> = [];
  statement.forEach((token, i) => {
    if (token.raw === "(") {
      const before = statement[i - 1];
      calls.push({ call: before?.kind === "word" ? before.raw : "", at: i, texts: 0 });
    } else if (token.raw === ")") calls.pop();
    else if (token.kind !== "word" && token.kind !== "mark") {
      const inside = calls.at(-1);
      if (!inside) throw unknownCode();
      literals.push({ token, call: inside.call, at: inside.at, first: inside.texts++ === 0 });
    }
  });
  return literals;
}

const LOCATORS = new Set([
  "locator", "frameLocator", "filter", "getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByAltText", "getByTitle", "getByTestId",
]);
/** The fixed words some calls take: a button, a key held down, what to wait for. */
const FIXED_WORDS = new Set(["left", "middle", "right", "Alt", "Control", "ControlOrMeta", "Meta", "Shift", "popup", "download"]);
const CALLS_WITH_FIXED_WORDS = new Set(["click", "dblclick", "hover", "check", "uncheck", "tap", "waitForEvent"]);
/** The calls whose text comes from the page or is written by another rule. */
const NOT_TYPED = new Set([...LOCATORS, "goto", "press", "toHaveText", "toContainText"]);

/** Words in the name of a field that nobody types a secret into. */
const ORDINARY = new Set(
  ("email mail username user name firstname lastname surname nickname company organization organisation address street city town state " +
    "province region country zip postcode postal phone telephone mobile date day month year time age birthday title subject message " +
    "comment comments note notes description search query keyword keywords quantity amount price website url language size color colour " +
    "category tag tags topic reason feedback guests").split(" "),
);

/** And words with which such a name is not that of an ordinary field: "Name of your first pet (security question)". */
const PERSONAL = /^(?:security|secure|answer|recovery|backup|passport|licen[cs]e|tax|bank|account)$/;

function isOrdinaryName(name: string): boolean {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/e-mail/gi, "email").toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.some((word) => ORDINARY.has(word)) && !words.some((word) => PERSONAL.test(word));
}

/** Something that was typed or chosen, or a value the test expects in a field. */
interface Typed {
  value: string;
  hint: string;
  what: string;
  /** It stays in the test as it is. */
  kept: boolean;
}

/** A dialog the recorder saw. It writes the same answer whatever the person clicked. */
const DIALOG = /^(page\d*) \. once \( 'dialog' , dialog => \{ console \. log \( `Dialog message: \$\{dialog\.message\(\)\}` \) ; dialog \. dismiss \( \) \. catch \( \( \) => \{ \} \) ; \} \) ;$/;

/** The key of `Shift+Tab`, `ControlOrMeta+a`, `Alt+€`. */
const KEYS = /^((?:(?:Alt|Control|ControlOrMeta|Meta|Shift)\+)*)([^])$/u;

class Recording {
  private readonly secrets: TestSecrets;
  private readonly statements: Token[][];
  private readonly texts: CodeText[] = [];
  private readonly typed: Typed[] = [];
  private readonly lines: string[] = [];
  private readonly notes = new Set<string>();
  private actions = 0;
  private checks = 0;

  constructor(source: string, private readonly options: RecordingOptions) {
    this.secrets = new TestSecrets(options.projectSecrets);
    this.statements = statementsOf(source);
    // What was typed can stand anywhere in the code, also before it was typed.
    for (const statement of this.statements) {
      if (DIALOG.test(joined(statement))) continue;
      const literals = literalsOf(statement);
      for (const literal of literals) {
        if (!isTyped(literal)) continue;
        const typed = this.typedValue(literal, literals);
        this.typed.push(typed);
        if (!typed.kept) this.secrets.add(typed.value, typed.hint, typed.what);
      }
    }
  }

  write(): RecordedTest {
    for (const statement of this.statements) this.statement(statement);
    if (this.checks === 0) {
      this.notes.add(
        "No check was recorded, so the test shows only that the steps can be done. Add one at its end, such as: " +
          'await expect(page.getByRole("heading", { name: "Welcome" })).toBeVisible();',
      );
    }
    const env = this.secrets.variables;
    const code = [
      'import { test, expect } from "@playwright/test";',
      "",
      ...(env.length > 0 ? [`// Set before running: ${env.map((v) => v.name).join(", ")}`] : []),
      `test(${stringCode(this.options.name)}, async ({ page }) => {`,
      ...this.lines.map((line) => `  ${line}`),
      "});",
      "",
    ].join("\n");
    this.secrets.checkCode(code, this.texts);
    return { code, env, notes: [...this.notes], actions: this.actions };
  }

  private statement(statement: readonly Token[]): void {
    const dialog = DIALOG.exec(joined(statement));
    if (dialog) {
      this.lines.push("// The recording does not say how this dialog was answered. To accept it: dialog.accept()");
      this.lines.push(`${dialog[1]}.once("dialog", (dialog) => dialog.dismiss());`);
      this.notes.add("A dialog appeared. The test dismisses it: change that line if you accepted it.");
      return;
    }
    const literals = literalsOf(statement);
    const start = joined(statement.slice(0, 3));
    if (start.startsWith("await expect (")) {
      if (this.leftOut(literals)) return;
      this.checks++;
    } else if (start.startsWith("await ") && !literals.some((l) => l.call === "goto")) this.actions++;

    const code = new Map<Token, string>();
    for (const literal of literals) {
      const written = this.literal(literal, literals);
      if (written === null) return;
      code.set(literal.token, written);
    }
    this.lines.push(statement.map((token, i) => (i === 0 ? "" : token.space) + (code.get(token) ?? token.raw)).join(""));
  }

  /** The code of one text; null when the whole statement is left out. */
  private literal(literal: Literal, literals: readonly Literal[]): string | null {
    const { token, call, first } = literal;
    const { value } = token;
    if (isTyped(literal)) {
      const { hint, what, kept } = this.typedValue(literal, literals);
      if (value === "" || kept) return this.text(what, value);
      return this.secrets.variable(value, hint, what);
    }
    if (token.kind === "pattern" || token.kind === "template") {
      // Neither can take a variable where a value stands, so the search at the end decides.
      this.texts.push({ what: "a pattern or a page structure", text: value, place: LOCATORS.has(call) });
      return token.raw;
    }
    if (call === "goto") return this.address(value);
    if (call === "press") return this.key(value);
    if (CALLS_WITH_FIXED_WORDS.has(call) || (call === "getByRole" && first)) return this.text(`${call}()`, value, true);
    const place = LOCATORS.has(call);
    const what = "a text on the page";
    return this.secrets.filledIn(value, (part) => (this.secrets.isIn(part, place) ? this.secrets.variable(part, "text", what) : this.text(what, part, place)), { place });
  }

  private address(address: string): string {
    const what = "an address";
    return this.secrets.address(address, what, (part) => this.secrets.filledIn(part, (rest) => this.text(what, rest, true), { place: true, inUrl: true }));
  }

  private text(what: string, text: string, place?: boolean): string {
    this.texts.push({ what, text, place });
    return stringCode(text);
  }

  private key(key: string): string | null {
    const [, held = "", char] = KEYS.exec(key) ?? [];
    // With Alt, or AltGr, a key types a character: one of a password, perhaps.
    if (char === undefined || !held.includes("Alt+") || /[A-Za-z0-9 ]/.test(char)) return this.text("press()", key, true);
    this.lines.push("// Left out: a key pressed with Alt, which typed a character. What was typed is filled in as a whole.");
    return null;
  }

  /** Leave out a check of the page's structure that shows what was typed or a secret: nothing could be put in its place. */
  private leftOut(literals: readonly Literal[]): boolean {
    const structure = literals.find((l) => l.token.kind === "template")?.token.value;
    if (structure === undefined) return false;
    const inField = structure.split("\n").map((line) => /: "?([^]*?)"?$/.exec(line)?.[1]);
    const typed = this.typed.some((t) => !t.kept && t.value !== "" && inField.includes(t.value));
    if (!typed && !this.secrets.isIn(structure)) return false;
    this.lines.push("// Left out: a check of the page's structure, because it showed something you typed, or a secret.");
    this.notes.add("A check of the page's structure was left out, because it showed something you typed, or a secret.");
    return true;
  }

  private typedValue({ token, call, at }: Literal, literals: readonly Literal[]): Typed {
    const { value } = token;
    if (token.kind !== "text") throw unknownCode();
    const names = literals.filter((l) => l.at < at && LOCATORS.has(l.call) && !(l.call === "getByRole" && l.first));
    const last = names.at(-1);
    const name = last === undefined ? "" : last.call === "locator" ? nameInSelector(last.token.value) : last.token.value;
    // A page may name its field after what is typed into it.
    const field = value.length > 3 && name.includes(value) ? "" : name;
    const named = field === "" ? "a field" : quoted(field);
    const chosen = call === "selectOption";
    const file = call === "setInputFiles";
    const ordinary = chosen || file || isOrdinaryName(field) || literals.some((l) => l.call === "getByRole" && l.first && l.token.value === "searchbox");
    return {
      value,
      hint: field || (file ? "file" : "value"),
      what: file
        ? `the path of the file to upload to ${named}`
        : chosen
          ? `what you chose in ${named}`
          : call === "toHaveValue"
            ? `the value to expect in ${named}`
            : `what you typed into ${named}`,
      kept: this.options.keepValues === true && ordinary && !names.some((l) => isSecretName(l.token.value)) && !this.secrets.isIn(value),
    };
  }
}

/** Whether a text is what someone typed or chose. That of a call nobody has thought of is. */
function isTyped({ token, call }: Literal): boolean {
  if (NOT_TYPED.has(call) || (call === "toMatchAriaSnapshot" && token.kind === "template")) return false;
  return !(CALLS_WITH_FIXED_WORDS.has(call) && FIXED_WORDS.has(token.value));
}

/** The test a recording becomes. Throws a {@link NotWritableError} when it could hold what it must not. */
export function recordedTest(source: string, options: RecordingOptions): RecordedTest {
  return new Recording(source, options).write();
}
