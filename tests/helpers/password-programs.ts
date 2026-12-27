/**
 * Stand-ins for the programs that keep passwords on each system, so that no
 * test touches the password store of the computer it runs on. They keep
 * what they are given, and note how they were called. POSIX only: they are
 * scripts with a first line that names Node.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface Call {
  args: string[];
  env: Record<string, string>;
  input: string;
}

export interface StandIn {
  file: string;
  /** Run this in place of what it does, to make it fail, hang or say something else. Undefined: as before. */
  answer: (js: string | undefined) => void;
  calls: () => Call[];
}

const HEAD = (dir: string, name: string): string => `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const kept = path.join(${JSON.stringify(dir)}, ".${name}-items.json");
const items = fs.existsSync(kept) ? JSON.parse(fs.readFileSync(kept, "utf8")) : {};
const keep = () => fs.writeFileSync(kept, JSON.stringify(items));
const args = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(path.join(${JSON.stringify(dir)}, "${name}.calls"), JSON.stringify({ args, env: process.env, input }) + "\\n");
const end = (code, out = "", err = "") => { fs.writeSync(1, out); fs.writeSync(2, err); process.exit(code); };
const instead = path.join(${JSON.stringify(dir)}, "${name}.instead.js");
if (fs.existsSync(instead)) new Function("args", "input", "end", fs.readFileSync(instead, "utf8"))(args, input, end);
else {
`;

/** \`security\` of macOS: commands on its input with -i, values in hexadecimal, 44 for nothing found. */
const SECURITY = `
  const words = args[0] === "-i" ? input.trim().match(/"[^"]*"|\\S+/g).map((w) => w.replace(/"/g, "")) : args;
  const after = (flag) => words[words.indexOf(flag) + 1];
  const own = words[words.length - 1].startsWith("/") ? words[words.length - 1] : "the user's own";
  const key = [own, after("-s"), after("-a")].join("|");
  if (words[0] === "add-generic-password") { items[key] = after("-X"); keep(); end(0); }
  if (!(key in items)) end(44, "", "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n");
  if (words[0] === "delete-generic-password") { delete items[key]; keep(); end(0, 'keychain: "x"\\n'); }
  const value = Buffer.from(items[key], "hex");
  const plain = value.every((b) => b >= 0x20 && b < 0x7f && b !== 0x5c);
  end(0, 'keychain: "x"\\nattributes:\\n', plain ? 'password: "' + value + '"\\n' : "password: 0x" + value.toString("hex").toUpperCase() + '  "..."\\n');
`;

/** What the script for PowerShell answers. The script itself runs only on Windows. */
const POWERSHELL = `
  const [action, target, user, value] = input.split("\\n");
  if (action === "set") { items[target] = value; keep(); end(0, "ok\\r\\n"); }
  if (!(target in items)) end(0, "error 1168\\r\\n");
  if (action === "remove") { delete items[target]; keep(); end(0, "ok\\r\\n"); }
  end(0, "ok " + items[target] + "\\r\\n");
`;

const SECRET_TOOL = `
  const key = JSON.stringify(args.filter((a) => !a.startsWith("--")).slice(1));
  if (args[0] === "store") { items[key] = input; keep(); end(0); }
  if (!(key in items)) end(1);
  if (args[0] === "clear") { delete items[key]; keep(); end(0); }
  end(0, items[key]);
`;

/** `op` of 1Password: the value of a field by its reference. A test gives it the items. */
const OP = `
  const no = (why) => end(1, "", "[ERROR] 2026/01/31 09:30:00 " + why + "\\n");
  if (args[0] !== "read" || args[1] !== "--no-newline") no("unknown command");
  const [vault, item, field] = args[2].replace("op://", "").split("/");
  const fields = items[vault + "/" + item];
  if (!fields) no('"' + item + '" isn\\'t an item in the "' + vault + '" vault. Specify the item with its UUID, name, or domain.');
  if (!(field in fields)) no("item '" + vault + "/" + item + "' does not have a field '" + field + "'");
  end(0, fields[field]);
`;

const BODIES = { security: SECURITY, "powershell.exe": POWERSHELL, "secret-tool": SECRET_TOOL, op: OP };

/** Give the stand-in for `op` in `dir` these items: `vault/item`, with the value of each field. */
export const has1PasswordItems = (dir: string, items: Record<string, Record<string, string>>): void =>
  fs.writeFileSync(path.join(dir, ".op-items.json"), JSON.stringify(items));

/** Put the stand-in for `name` into `dir`. */
export function standIn(dir: string, name: keyof typeof BODIES): StandIn {
  const file = path.join(dir, name);
  const instead = path.join(dir, `${name}.instead.js`);
  const calls = path.join(dir, `${name}.calls`);
  fs.writeFileSync(file, `${HEAD(dir, name)}${BODIES[name]}}\n`, { mode: 0o755 });
  return {
    file,
    answer: (js) => (js === undefined ? fs.rmSync(instead, { force: true }) : fs.writeFileSync(instead, js)),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call) : []),
  };
}
