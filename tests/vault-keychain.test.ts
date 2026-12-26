/**
 * The password store of each system, with a stand-in for its program. What
 * matters most is where the value goes: only to the program's input and
 * from its output. tests/vault-real-store.test.ts uses the real ones.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { runInCallScope } from "../src/core/call-scope.js";
import { VaultError } from "../src/core/vault/errors.js";
import { macValue, systemKeychain, VALUE_MAX_BYTES, type Keychain, type KeychainItem } from "../src/core/vault/keychain.js";
import { findProgram } from "../src/core/vault/program.js";
import { PASSWORD } from "./helpers/find-secret.js";
import { standIn, type StandIn } from "./helpers/password-programs.js";

const LIMIT = 10_000;
const ITEM: KeychainItem = { secret: "shop-test", site: "https://test.example.com", field: "password" };

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-vault-test-")));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** For each system its store, with the stand-in for its program in `folder`. */
const SYSTEMS: Array<[string, (folder: string) => { keychain: Keychain; program: StandIn }]> = [
  [
    "macOS",
    (folder) => {
      const program = standIn(folder, "security");
      return { program, keychain: systemKeychain({ platform: "darwin", program: program.file, file: path.join(folder, "test.keychain-db") }) };
    },
  ],
  [
    "Windows",
    (folder) => {
      const program = standIn(folder, "powershell.exe");
      return { program, keychain: systemKeychain({ platform: "win32", program: program.file }) };
    },
  ],
  [
    "Linux",
    (folder) => ({ program: standIn(folder, "secret-tool"), keychain: systemKeychain({ platform: "linux" }) }),
  ],
];

// The stand-ins are scripts that Windows cannot start. There, the real store is used in tests/vault-real-store.test.ts.
describe.skipIf(process.platform === "win32").each(SYSTEMS)("the password store of %s", (_system, open) => {
  // One stand-in for all tests: macOS takes a quarter of a second to look at a new program.
  let folder: string;
  let keychain: Keychain;
  let program: StandIn;

  beforeAll(() => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-vault-test-")));
    ({ keychain, program } = open(folder));
  });
  beforeEach(() => {
    vi.stubEnv("PATH", folder);
  });
  afterEach(() => program.answer(undefined));
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it.each([
    ["a plain value", "correct-horse-example"],
    ["quotes, spaces, backslashes and signs", PASSWORD],
    ["characters of other alphabets", " \u043f\u0430\u0440\u043e\u043b\u044c \u5bc6\u7801 \u{1F511} "],
    ["something that looks like an option", "-w --help"],
    ["the longest value", "x".repeat(VALUE_MAX_BYTES)],
  ])("gives back what it was given: %s", async (_what, value) => {
    await keychain.set(ITEM, value, LIMIT);

    expect(await keychain.get(ITEM, LIMIT)).toBe(value);
  });

  it("puts a new value in the place of the old one, and deletes it", async () => {
    await keychain.set(ITEM, "correct-horse-one", LIMIT);
    await keychain.set(ITEM, "correct-horse-two", LIMIT);
    expect(await keychain.get(ITEM, LIMIT)).toBe("correct-horse-two");

    await keychain.remove(ITEM, LIMIT);
    expect(await keychain.get(ITEM, LIMIT)).toBeUndefined();
    await keychain.remove(ITEM, LIMIT);
  });

  it("does not find a value for another site, secret or field", async () => {
    await keychain.set(ITEM, "correct-horse-one", LIMIT);

    expect(await keychain.get({ ...ITEM, site: "https://test.example.com:8443" }, LIMIT)).toBeUndefined();
    expect(await keychain.get({ ...ITEM, secret: "shop" }, LIMIT)).toBeUndefined();
    expect(await keychain.get({ ...ITEM, field: "username" }, LIMIT)).toBeUndefined();
  });

  it("never puts the value into an argument or the environment of the program", async () => {
    const before = program.calls().length;
    await keychain.set(ITEM, PASSWORD, LIMIT);
    await keychain.get(ITEM, LIMIT);
    await keychain.remove(ITEM, LIMIT);

    const calls = program.calls().slice(before);
    expect(calls).toHaveLength(3);
    const bytes = [Buffer.from(PASSWORD), Buffer.from(PASSWORD, "utf16le")];
    const forms = [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD), ...bytes.flatMap((b) => [b.toString("hex"), b.toString("base64")])];
    const visible = calls.map(({ args, env }) => [...args, ...Object.entries(env).flat()].join("\n"));
    expect(forms.filter((form) => visible.some((text) => text.toLowerCase().includes(form.toLowerCase())))).toEqual([]);
    // It did get there, or the check above says nothing.
    expect(forms.some((form) => calls[0]!.input.includes(form))).toBe(true);
  });

  it("keeps PixelCheck's own secrets from the program", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
    vi.stubEnv("ADMIN_COOKIE", "placeholder");

    await keychain.get(ITEM, LIMIT);

    const names = Object.keys(program.calls().at(-1)!.env);
    expect(names).toContain("PATH");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    expect(names).not.toContain("ADMIN_COOKIE");
  });

  it("says why it failed, in the words of the program", async () => {
    program.answer('end(1, "", "\\nthe store is locked\\n")');

    for (const use of [() => keychain.set(ITEM, "correct-horse", LIMIT), () => keychain.get(ITEM, LIMIT), () => keychain.remove(ITEM, LIMIT)]) {
      const err = await use().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VaultError);
      expect((err as Error).message).toContain("the store is locked");
    }
  });

  it("does not wait forever for a store that is locked", async () => {
    program.answer("setTimeout(() => end(0), 60_000)");

    await expect(keychain.get(ITEM, 700)).rejects.toThrow(/did not answer within 1 s\. It may be waiting for your user/);
  });

  it("stops with the call it belongs to", async () => {
    program.answer("setTimeout(() => end(0), 60_000)");
    const call = new AbortController();
    setTimeout(() => call.abort(new Error("the client went away")), 200);
    const started = Date.now();

    await expect(runInCallScope(call.signal, () => keychain.get(ITEM, 30_000))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.skipIf(process.platform === "win32")("the keychain of macOS", () => {
  it("names the keychain file in every command", async () => {
    const program = standIn(dir, "security");
    const file = path.join(dir, "other one.keychain-db");
    const keychain = systemKeychain({ platform: "darwin", program: program.file, file });

    await keychain.set(ITEM, "correct-horse", LIMIT);
    await keychain.get(ITEM, LIMIT);
    await keychain.remove(ITEM, LIMIT);

    const [set, get, remove] = program.calls();
    expect(set!.args).toEqual(["-i"]);
    expect(set!.input.trimEnd().endsWith(`"${file}"`)).toBe(true);
    expect(get!.args.at(-1)).toBe(file);
    expect(remove!.args.at(-1)).toBe(file);
  });

  it("does not take an answer it cannot read for a password", async () => {
    const program = standIn(dir, "security");
    program.answer('end(0, "", "password: \\n")');

    await expect(systemKeychain({ platform: "darwin", program: program.file }).get(ITEM, LIMIT)).rejects.toThrow("its answer could not be read");
  });
});

it.each([
  ['password: "correct horse"\n', "correct horse"],
  ['password: "with "quotes" in it"\n', 'with "quotes" in it'],
  ['password: "0x41"\n', "0x41"],
  ['password: 0x6B5C71  "k\\134q"\n', "k\\q"],
  ["password: \n", undefined],
  ["", undefined],
])("reads %j as %j", (printed, value) => {
  expect(macValue(`keychain: "x"\n${printed}`)).toBe(value);
});

describe("a store that cannot be used", () => {
  it("is an error that says what to install on Linux", async () => {
    vi.stubEnv("PATH", dir);

    await expect(systemKeychain({ platform: "linux" }).set(ITEM, "correct-horse", LIMIT)).rejects.toThrow(/secret-tool.*is not installed.*libsecret-tools/s);
  });

  it("is an error when its program cannot be started", async () => {
    await expect(systemKeychain({ platform: "win32", program: path.join(dir, "none.exe") }).get(ITEM, LIMIT)).rejects.toThrow("could not be started: ENOENT");
  });

  it("is an error on a system PixelCheck does not know", () => {
    expect(() => systemKeychain({ platform: "freebsd" })).toThrow(VaultError);
  });

  it("is an error for a keychain file on another system than macOS", () => {
    expect(() => systemKeychain({ platform: "linux", file: "/x.keychain-db" })).toThrow("Only macOS has keychains in files");
  });

  it("is an error for a path that would end the quotes it is put in", () => {
    expect(() => systemKeychain({ platform: "darwin", file: '/a" -X 00 "' })).toThrow(VaultError);
  });
});

describe.skipIf(process.platform === "win32")("looking for a program", () => {
  it("passes over the folders a project puts on the PATH", () => {
    const own = path.join(dir, "node_modules", ".bin");
    const real = path.join(dir, "bin");
    for (const folder of [own, real]) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "op"), "#!/bin/sh\n", { mode: 0o755 });
    }
    vi.stubEnv("PATH", ["bin", ".", own, real].join(path.delimiter));

    expect(findProgram("op")).toBe(path.join(real, "op"));
  });

  it("wants a file that can be run", () => {
    fs.mkdirSync(path.join(dir, "op"));
    fs.writeFileSync(path.join(dir, "secret-tool"), "", { mode: 0o644 });
    vi.stubEnv("PATH", dir);

    expect(findProgram("op")).toBeUndefined();
    expect(findProgram("secret-tool")).toBeUndefined();
  });
});
