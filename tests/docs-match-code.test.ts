/**
 * The documents name only settings, commands, options and pages that exist.
 *
 * They once told the reader to run `ai-audit`, a command that had been gone
 * for four major versions, to pass `--no-screenshots` and to set
 * `AUDIT_MEMORY_TTL_DAYS`, which no version ever read.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import { ARTIFACT_KINDS } from "../src/core/artifacts-prune.js";
import { ScenarioSchema, StepSchema } from "../src/core/types.js";

const REPO = path.resolve(__dirname, "..");
const read = (file: string): string => fs.readFileSync(path.join(REPO, file), "utf8");

/** Every file of `folder` whose name ends in one of `endings`, with folders below it. */
function filesOf(folder: string, endings: RegExp): string[] {
  return fs
    .readdirSync(path.join(REPO, folder), { recursive: true, encoding: "utf8" })
    .map((name) => path.posix.join(folder, name.split(path.sep).join("/")))
    .filter((file) => endings.test(file) && fs.statSync(path.join(REPO, file)).isFile());
}

/** What a reader follows today: not the history, the decision records and the release notes. */
const DOCS = [
  "README.md",
  "FAQ.md",
  "PRIVACY.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "extensions/scenario-recorder/README.md",
  ...filesOf("docs", /\.(?:md|yml)$/).filter((file) => !/^docs\/(?:decisions|releases|schemas|api|v0\.3-overview)/.test(file)),
  ...filesOf("skills", /\.md$/),
];

const SOURCE = [...filesOf("src", /\.(?:ts|js|mjs|html)$/), ...filesOf("scripts", /\.(?:ts|mjs|sh)$/)].map(read).join("\n");
const COMMANDS = [read("src/cli.ts"), ...filesOf("src/commands", /\.ts$/).map(read)].join("\n");

/** `[document, line number, line]` for every line of every document. */
const LINES = DOCS.flatMap((file) => read(file).split("\n").map((line, i) => [file, i + 1, line] as const));

describe("the documents", () => {
  it("name only environment variables that something reads", () => {
    const known = new Set(SOURCE.match(/\b(?:PIXELCHECK|AUDIT)_[A-Z0-9_]*[A-Z0-9]\b/g));
    for (const kind of ARTIFACT_KINDS) {
      const stem = kind === "diagnoses" ? "DIAGNOSE" : kind.toUpperCase();
      known.add(`AUDIT_${stem}_DIR`).add(`AUDIT_${stem}_RETENTION_DAYS`);
    }
    const wrong = LINES.flatMap(([file, n, line]) =>
      (line.match(/\b(?:PIXELCHECK|AUDIT|AI_BROWSER_AUDITOR)_[A-Z0-9_]*[A-Z0-9]\b/g) ?? [])
        .filter((name) => !known.has(name))
        .map((name) => `${file}:${n} ${name}`),
    );
    expect(wrong).toEqual([]);
  });

  it("name only commands and options that exist", () => {
    // `add("open", …)` is how the commands for one page are declared.
    const commands = new Set([...COMMANDS.matchAll(/(?:\.command\(\s*|\badd\(\s*|name: )"([a-z-]+)/g)].map((m) => m[1]));
    const options = new Set([...(COMMANDS.match(/--[a-z][\w-]*\w/g) ?? []), "--version", "--help"]);
    const wrong: string[] = [];
    for (const [file, n, line] of LINES) {
      if (/\bai-audit\b/.test(line)) wrong.push(`${file}:${n} ai-audit`);
      for (const [, command, rest] of line.matchAll(/(?:^\s*(?:\$ |npx (?:-y )?)?|`(?:npx (?:-y )?)?|run: (?:npx )?)pixelcheck ([a-z-]+)([^`#|]*)/g)) {
        if (!commands.has(command!) && !options.has(command!)) wrong.push(`${file}:${n} pixelcheck ${command}`);
        for (const option of rest!.match(/--[a-z][\w-]*\w/g) ?? []) {
          if (!options.has(option)) wrong.push(`${file}:${n} pixelcheck ${command} ${option}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("name only scenario steps that exist, with the settings they have", () => {
    const steps = new Map(StepSchema.options.map((option) => [option.shape.type.value as string, option.shape as Record<string, unknown>]));
    const wrong = LINES.flatMap(([file, n, line]) =>
      (line.match(/\bassert_[a-z_]*[a-z]\b/g) ?? []).filter((name) => !steps.has(name)).map((name) => `${file}:${n} ${name}`),
    );
    /** Every list of steps in a YAML example, at any depth. */
    const listsIn = (value: unknown): Record<string, unknown>[][] => {
      if (Array.isArray(value)) {
        const own = value.length > 0 && value.every((v) => typeof v === "object" && v !== null && typeof v.type === "string");
        return own ? [value] : value.flatMap(listsIn);
      }
      return typeof value === "object" && value !== null ? Object.values(value).flatMap(listsIn) : [];
    };
    let examples = 0;
    for (const file of DOCS.filter((name) => name.endsWith(".md"))) {
      for (const [, indent, block] of read(file).matchAll(/^( *)```ya?ml\n([\s\S]*?)^ *```/gm)) {
        const text = block!.replace(new RegExp(`^${indent}`, "gm"), "");
        const example = parseYaml(text, { logLevel: "silent" });
        if (example?.id && example.steps) {
          for (const issue of ScenarioSchema.safeParse(example).error?.issues ?? []) wrong.push(`${file} ${example.id}: ${issue.path.join(".")} ${issue.message}`);
        }
        for (const step of listsIn(example).flat()) {
          examples++;
          const shape = steps.get(step.type as string);
          if (!shape) wrong.push(`${file} type: ${step.type}`);
          else for (const key of Object.keys(step)) if (!(key in shape)) wrong.push(`${file} ${step.type}: ${key}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(examples).toBeGreaterThan(10);
    const list = /^\*\*(\d+) step types\*\*: (.+)$/m.exec(read("README.md"))!;
    expect([...list[2]!.matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1]).sort()).toEqual([...steps.keys()].sort());
    expect(Number(list[1])).toBe(steps.size);
    const guide = read("docs/writing-scenarios.md");
    expect([...steps.keys()].filter((name) => !guide.includes(`\`${name}\``))).toEqual([]);
  });

  it("link to files and headings that are there", () => {
    /** The anchors GitHub gives the headings of a document. */
    const anchorsOf = (file: string): Set<string> => {
      const seen = new Map<string, number>();
      const anchors = new Set<string>();
      let code = false;
      for (const line of read(file).split("\n")) {
        if (/^\s*(?:```|~~~)/.test(line)) code = !code;
        const heading = code ? null : /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
        if (!heading) continue;
        const text = heading[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "");
        const anchor = text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
        const times = seen.get(anchor) ?? 0;
        seen.set(anchor, times + 1);
        anchors.add(times === 0 ? anchor : `${anchor}-${times}`);
      }
      for (const [, id] of read(file).matchAll(/<a (?:id|name)="([^"]+)"/g)) anchors.add(id!);
      return anchors;
    };
    const wrong: string[] = [];
    for (const file of [...DOCS, "MIGRATION.md"].filter((name) => name.endsWith(".md"))) {
      const text = read(file).replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, "");
      for (const [, target] of text.matchAll(/\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) {
        // The published documents name files the package leaves out by their address in the repository.
        const [, inRepo] = /^https:\/\/github\.com\/xcodethink\/pixelcheck\/(?:blob|tree)\/main\/(.+)$/.exec(target!) ?? [];
        if (!inRepo && /^(?:https?:|mailto:|#$)/.test(target!)) continue;
        const [where, anchor] = (inRepo ?? target!).split("#") as [string, string | undefined];
        const from = inRepo ? "." : path.posix.dirname(file);
        const to = where === "" ? file : path.posix.normalize(path.posix.join(from, decodeURI(where)));
        if (!fs.existsSync(path.join(REPO, to))) wrong.push(`${file}: ${target}`);
        else if (anchor && to.endsWith(".md") && !anchorsOf(to).has(anchor)) wrong.push(`${file}: ${target}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("link, in the npm package, only to files that are in it", () => {
    const { files } = JSON.parse(read("package.json")) as { files: string[] };
    const packed = (file: string): boolean =>
      file === "package.json" || files.some((entry) => entry === file || (entry.endsWith("/") && `${file}/`.startsWith(entry)));
    const documents = files.filter((name) => name.endsWith(".md"));
    expect(documents.sort()).toEqual(["CHANGELOG.md", "PRIVACY.md", "README.md", "SECURITY.md"]);
    const missing = documents.flatMap((file) =>
      [...read(file).matchAll(/\]\(<?(?!https?:|mailto:|#)([^)\s>#]+)/g)]
        .map(([, target]) => path.posix.normalize(target!))
        .filter((target) => !packed(target))
        .map((target) => `${file}: ${target}`),
    );
    expect(missing).toEqual([]);
  });
});
