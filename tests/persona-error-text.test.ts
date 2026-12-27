/**
 * A persona file that cannot be read or parsed is named in the error, with
 * the kind of problem, but its text is not repeated. `audit_url` takes
 * `personas_dir` from the caller, and the error goes back to the caller.
 * `list_personas` only counts such a file.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { loadPersonaFile, loadPersonas } from "../src/core/persona.js";
import { listPersonasTool } from "../src/mcp/tools/list-personas.js";

const SECRET = "private-text-not-to-repeat";

const VALID = `id: u1
display_name: User One
country: JP
language: ja
locale: ja-JP
timezone: Asia/Tokyo
device_class: desktop
payment_tier: free
mental_model: casual user
`;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "persona-error-text-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, body: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body);
  return p;
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected an error");
}

describe("persona errors do not repeat the file's text", () => {
  it("a file that is not valid YAML: the file, the position, no text", () => {
    const p = write("config.yaml", `db:\n  host_note: ${SECRET}: oops\n`);
    const msg = messageOf(() => loadPersonaFile(p));
    expect(msg).toMatch(/^Invalid persona config\.yaml: not valid YAML at line 2, column \d+/);
    expect(msg).not.toContain(SECRET);
    expect(msg).not.toContain("host_note");
  });

  it("a test_credentials entry of the wrong type: the field, not the file's key", () => {
    const p = write("creds.yaml", `${VALID}test_credentials:\n  ${SECRET}: 12345\n`);
    const msg = messageOf(() => loadPersonaFile(p));
    expect(msg).toMatch(/Invalid persona creds\.yaml/);
    expect(msg).toMatch(/test_credentials: /);
    expect(msg).not.toContain(SECRET);
  });

  it.each([
    ["a misspelt field", `    value: x\n    ${SECRET}: true\n`],
    ["no value", "    secret: true\n"],
    ["a secret that is not true or false", `    value: x\n    secret: ${SECRET}\n`],
    ["a value that is a number", "    value: 12345\n"],
  ])("a credential with %s: how one is written, and nothing of the file", (_what, fields) => {
    const msg = messageOf(() => loadPersonaFile(write("creds.yaml", `${VALID}test_credentials:\n  my_${SECRET}:\n${fields}`)));
    expect(msg).toBe("Invalid persona creds.yaml:\n  - test_credentials: a credential is text (a number in quotes), or `value` with `secret: true` or `secret: false`");
  });

  it("schema errors still name the persona's own fields", () => {
    const p = write("bad.yaml", VALID.replace("country: JP", "country: JPN") + "viewport:\n  width: wide\n  height: 800\n");
    const msg = messageOf(() => loadPersonaFile(p));
    expect(msg).toMatch(/country: /);
    expect(msg).toMatch(/viewport\.width: /);
  });

  it("a file that cannot be read: the file and the error code", () => {
    fs.mkdirSync(path.join(dir, "folder.yaml"));
    const msg = messageOf(() => loadPersonaFile(path.join(dir, "folder.yaml")));
    expect(msg).toMatch(/^Could not read persona folder\.yaml \(E[A-Z]+\)\.$/);
  });

  it("loadPersonas and list_personas reply without the file's text", async () => {
    write("a.yaml", VALID);
    write("leak.yml", `token: [${SECRET}\n`);
    expect(messageOf(() => loadPersonas(dir))).toMatch(/Invalid persona leak\.yml: not valid YAML/);
    expect(messageOf(() => loadPersonas(dir))).not.toContain(SECRET);
    vi.stubEnv("PIXELCHECK_SCENARIO_DIRS", dir);
    const reply = await listPersonasTool.handler({ personas_dir: dir }).then(
      (r) => JSON.stringify(r),
      (err: unknown) => (err as Error).message,
    );
    expect(reply).toContain("User One");
    expect(reply).toContain("1 other YAML file there is not a valid persona");
    expect(reply).not.toContain("leak.yml");
    expect(reply).not.toContain(SECRET);
  });
});
