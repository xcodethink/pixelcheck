/**
 * What PixelCheck itself says when a call fails must arrive whole. The first
 * line of an error is cut at 200 characters (see src/core/error-text.ts), so
 * a longer message needs a line break before that, or it loses its end, which
 * is where it says what to do. This reads every message in the source.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ERROR_LINE_MAX } from "../src/core/error-text.js";

/** In front of a message can stand the tool or the step: "list_scenarios failed: ", "step 12 (fill_secret): ". */
const PREFIX = 25;
/** What a value in a message is taken to be long: a selector, a name, a number. */
const VALUE = "x".repeat(12);

/** Errors a reply gives without cutting them (thrownToolError, and refusal() of the password store), and errors only a terminal shows. */
const SAID_WHOLE = /^(Session|SessionArgument|BrowserArgument|CallerAudit|Job|Export|Vault|ConsentDeclined|MigrationVersion|MissingKey|NetGuardUnavailable|Daemon|Usage)Error$/;
const TERMINAL_ONLY = ["src/cli.ts", "src/commands/", "src/core/browser-install.ts", "src/core/unpack-zip.ts", "src/core/stagehand-wrapper.ts", "src/core/scenario.ts", "src/core/consent.ts", "src/core/db-migrate.ts"];

function text(node: ts.Expression): string {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => text(s.expression) + s.literal.text).join("");
  if (ts.isParenthesizedExpression(node)) return text(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return text(node.left) + text(node.right);
  if (ts.isConditionalExpression(node)) return [text(node.whenTrue), text(node.whenFalse)].sort((a, b) => b.length - a.length)[0]!;
  return VALUE;
}

function className(node: ts.Node): string {
  for (let n: ts.Node | undefined = node; n; n = n.parent) if (ts.isClassDeclaration(n)) return n.name?.text ?? "";
  return "";
}

function tooLong(file: string, source: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const own = ts.isNewExpression(node) ? node.expression.getText() : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword ? className(node) : "";
    const message = /Error$/.test(own) && !SAID_WHOLE.test(own) ? (node as ts.NewExpression | ts.CallExpression).arguments?.[0] : undefined;
    if (message) {
      const first = text(message).split("\n")[0]!;
      if (first.length + PREFIX > ERROR_LINE_MAX) found.push(`${file}:${parsed.getLineAndCharacterOfPosition(node.getStart()).line + 1} (${first.length}): ${first}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

describe("PixelCheck's own error messages", () => {
  // Read here and not in the test: on a busy machine, parsing every file takes longer than a test may.
  const files = fs
    .readdirSync("src", { recursive: true, encoding: "utf8" })
    .map((f) => path.posix.join("src", f.split(path.sep).join("/")))
    .filter((f) => f.endsWith(".ts") && !f.startsWith("src/vendor/") && !TERMINAL_ONLY.some((t) => f.startsWith(t)));
  const cut = files.flatMap((f) => tooLong(f, fs.readFileSync(f, "utf8")));

  it("say what to do before the first line is cut", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(cut).toEqual([]);
  });

  it("are found when they are too long, also in parts and in a class", () => {
    const long = "y".repeat(190);
    expect(tooLong("a.ts", `throw new Error("${long}")`)).toHaveLength(1);
    expect(tooLong("a.ts", `throw new Error("${long.slice(95)}" + \`\${1}${long.slice(95)}\`)`)).toHaveLength(1);
    expect(tooLong("a.ts", `class PageError extends Error { constructor() { super("${long}") } }`)).toHaveLength(1);
    expect(tooLong("a.ts", `throw new Error("${long.slice(95)}\\n${long.slice(95)}")`)).toEqual([]);
  });
});
