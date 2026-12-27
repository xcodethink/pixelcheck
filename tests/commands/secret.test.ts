/**
 * `pixelcheck secret`: what it asks, where the answers go, and that they are
 * in nothing it prints or writes.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openPrompt, PromptEndedError, type Prompt } from "../../src/commands/hidden-prompt.js";
import { secretAddCommand, secretListCommand, secretRemoveCommand, type SecretCommandIo } from "../../src/commands/secret.js";
import { _forgetKnownSecretsForTests } from "../../src/core/known-secrets.js";
import { VaultError } from "../../src/core/vault/errors.js";
import { changeEntries, fetchValue, listFile, secretEntries, secretEntry, type SecretEntry } from "../../src/core/vault/store.js";
import { findSecret, PASSWORD } from "../helpers/find-secret.js";
import { kept, onUse } from "../helpers/memory-keychain.js";
import { has1PasswordItems, standIn, type StandIn } from "../helpers/password-programs.js";

vi.mock("../../src/core/vault/keychain.js", async (original) => ({
  ...(await original<typeof import("../../src/core/vault/keychain.js")>()),
  systemKeychain: (await import("../helpers/memory-keychain.js")).memoryKeychain,
}));

const SITE = "https://test.example.com";
const USER = "alice@example.com";

let home: string;
let said: string[];
let errors: string[];
let questions: string[];

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-secret-test-")));
  vi.stubEnv("PIXELCHECK_HOME", home);
  said = [];
  errors = [];
  questions = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  kept.clear();
  onUse.run = undefined;
  _forgetKnownSecretsForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

/** A terminal at which `answers` are given in this order. */
function at(...answers: string[]): SecretCommandIo {
  const answer = async (question: string): Promise<string> => {
    questions.push(question);
    const next = answers.shift();
    if (next === undefined) throw new PromptEndedError();
    return next;
  };
  const prompt: Prompt = { ask: answer, askHidden: (question) => answer(`hidden: ${question}`), close: () => undefined };
  return { out: (line) => said.push(line), err: (line) => errors.push(line), prompt: () => prompt };
}

const entry = (over: Partial<SecretEntry> = {}): SecretEntry => ({ name: "shop-test", site: SITE, fields: ["username", "password"], source: { kind: "system" }, ...over });

describe("adding a secret", () => {
  it("keeps the values in the store, and only the name and the site in its own list", async () => {
    expect(await secretAddCommand("shop-test", { site: `${SITE}/login?next=%2F` }, at(USER, PASSWORD, PASSWORD))).toBe(0);

    expect([...kept.values()].sort()).toEqual([PASSWORD, USER].sort());
    expect(secretEntries()).toEqual([entry()]);
    expect(findSecret(PASSWORD, { said: said.join("\n"), errors: errors.join("\n") }, home)).toEqual([]);
    expect(findSecret(USER, { said: said.join("\n"), errors: errors.join("\n") }, home)).toEqual([]);
    expect(said.join("\n")).toContain(`typed only into pages of ${SITE}.`);
    expect(said.at(-1)).toContain('{"type": "fill_secret", "selector": "...", "secret": "shop-test"}');
  });

  it("asks for the password twice, and without showing it", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, PASSWORD));

    expect(questions).toEqual(["User name (Enter for none): ", "hidden: Password (not shown): ", "hidden: Password again: "]);
    expect(secretEntries()).toEqual([entry({ fields: ["password"] })]);
  });

  it("asks again when the two are not the same, and saves nothing after three times", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, "another", PASSWORD, PASSWORD))).toBe(0);
    expect(errors).toEqual(["The two are not the same."]);

    expect(await secretAddCommand("other", { site: SITE }, at("", PASSWORD, "a", PASSWORD, "b", PASSWORD, "c"))).toBe(2);
    expect(errors.at(-1)).toBe("Nothing was saved.");
    expect(secretEntries()).toHaveLength(1);
  });

  it.each([
    ["too short to be kept out of a reply", "abc"],
    ["empty", ""],
    ["with a line break in it", "correct\nhorse"],
    ["longer than some stores take", "x".repeat(1_001)],
  ])("refuses a password that is %s", async (_what, password) => {
    expect(await secretAddCommand("shop-test", { site: SITE }, at("", password, password, password))).toBe(2);

    expect(errors[0]).toMatch(/^It cannot be used: /);
    expect(kept.size).toBe(0);
    expect(secretEntries()).toEqual([]);
  });

  it("takes a short user name", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE }, at("bob", PASSWORD, PASSWORD))).toBe(0);
  });

  it("does not read a password from a pipe", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE }, { ...at(PASSWORD), prompt: undefined })).toBe(2);

    expect(errors[0]).toContain("needs a terminal");
    expect(kept.size).toBe(0);
  });

  it.each([
    ["Shop", SITE],
    ["-x", SITE],
    ["a b", SITE],
    ["../x", SITE],
    ["shop-test", "test.example.com"],
    ["shop-test", "http://test.example.com"],
    ["shop-test", "https://*.example.com"],
    ["shop-test", "file:///etc/passwd"],
  ])("refuses the name %j for the site %j before it asks anything", async (name, site) => {
    expect(await secretAddCommand(name, { site }, at("", PASSWORD, PASSWORD))).toBe(2);

    expect(questions).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it.each([
    ["http://localhost:3000/login", "http://localhost:3000"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["HTTPS://Test.Example.com:443/", SITE],
  ])("binds %s to %s", async (site, origin) => {
    await secretAddCommand("shop-test", { site }, at("", PASSWORD, PASSWORD));

    expect(secretEntry("shop-test").site).toBe(origin);
  });

  it("finds out that the store cannot be used before it asks anything", async () => {
    onUse.run = () => {
      throw new VaultError("the test store is locked.");
    };

    expect(await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, PASSWORD))).toBe(2);
    expect(questions).toEqual([]);
    expect(errors).toEqual(["The test store is locked."]);
  });

  it("leaves nothing behind when the store takes only one of the two", async () => {
    onUse.run = (action, { field }) => {
      if (action === "set" && field === "password") throw new VaultError("the test store is full.");
    };

    expect(await secretAddCommand("shop-test", { site: SITE }, at(USER, PASSWORD, PASSWORD))).toBe(2);
    expect(kept.size).toBe(0);
    expect(secretEntries()).toEqual([]);
  });

  it("does not say saved when the store gives something else back", async () => {
    onUse.run = (action, item) => {
      if (action === "get") kept.set(["", item.secret, item.site, item.field].join("|"), "cut off");
    };

    expect(await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, PASSWORD))).toBe(2);
    expect(errors).toEqual(["The test store did not give back the password it was given."]);
    expect(secretEntries()).toEqual([]);
  });

  it("stops with Ctrl+C", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE }, at(USER))).toBe(130);
    expect(kept.size).toBe(0);
  });

  it("wants a keychain file that is there", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE, keychain: path.join(home, "none.keychain-db") }, at("", PASSWORD, PASSWORD))).toBe(2);
    expect(errors[0]).toContain("There is no keychain at");

    const file = path.join(home, "own.keychain-db");
    fs.writeFileSync(file, "");
    expect(await secretAddCommand("shop-test", { site: SITE, keychain: file }, at("", PASSWORD, PASSWORD))).toBe(0);
    expect(secretEntry("shop-test").source).toEqual({ kind: "system", keychain: file });
    expect([...kept.keys()]).toEqual([`${file}|shop-test|${SITE}|password`]);
  });
});

describe("replacing a secret", () => {
  beforeEach(async () => {
    await secretAddCommand("shop-test", { site: SITE }, at(USER, PASSWORD, PASSWORD));
    questions = [];
  });

  it("is refused without --replace", async () => {
    expect(await secretAddCommand("shop-test", { site: "https://other.example.com" }, at("", "correct-horse", "correct-horse"))).toBe(2);

    expect(errors[0]).toContain(`There is a secret shop-test already, for ${SITE}`);
    expect(questions).toEqual([]);
    expect(secretEntries()).toEqual([entry()]);
  });

  it("leaves no value of the old one in the store", async () => {
    expect(await secretAddCommand("shop-test", { site: "https://other.example.com", replace: true }, at("", "correct-horse", "correct-horse"))).toBe(0);

    expect(Object.fromEntries(kept)).toEqual({ "|shop-test|https://other.example.com|password": "correct-horse" });
    expect(secretEntries()).toEqual([entry({ site: "https://other.example.com", fields: ["password"] })]);
  });

  it("keeps what is there when it is stopped or fails", async () => {
    const before = Object.fromEntries(kept);
    expect(await secretAddCommand("shop-test", { site: SITE, replace: true }, at("", PASSWORD))).toBe(130);

    onUse.run = (action) => {
      if (action === "set") throw new VaultError("the test store is locked.");
    };
    expect(await secretAddCommand("shop-test", { site: SITE, replace: true }, at("", "correct-horse", "correct-horse"))).toBe(2);
    expect(Object.fromEntries(kept)).toEqual(before);
    expect(secretEntries()).toEqual([entry()]);
  });
});

describe.skipIf(process.platform === "win32")("a login that stays in 1Password", () => {
  const ITEM = "op://Private/My Shop";
  let op: StandIn;
  const useItem = (answer: string, over: Partial<Parameters<typeof secretAddCommand>[1]> = {}) => secretAddCommand("shop-test", { site: SITE, op: ITEM, ...over }, at(answer));

  beforeEach(() => {
    vi.stubEnv("PATH", home);
    op = standIn(home, "op");
    has1PasswordItems(home, { "Private/My Shop": { username: USER, password: PASSWORD } });
  });

  it("is used after the user said yes to the site, and nothing of it is copied", async () => {
    expect(await useItem("yes")).toBe(0);

    expect(questions).toEqual([expect.stringMatching(/op:\/\/Private\/My Shop .*only into pages of https:\/\/test\.example\.com\. .*\(yes\/no\)/)]);
    expect(secretEntries()).toEqual([entry({ source: { kind: "1password", item: ITEM } })]);
    expect(kept.size).toBe(0);
    const written = { said: said.join("\n"), errors: errors.join("\n"), list: fs.readFileSync(listFile(), "utf8"), args: JSON.stringify(op.calls().map((c) => c.args)) };
    // The stand-in keeps its items in the home folder, so another one is looked through.
    fs.mkdirSync(path.join(home, "empty"));
    for (const secret of [PASSWORD, USER]) expect(findSecret(secret, written, path.join(home, "empty"))).toEqual([]);
    expect(await fetchValue(secretEntry("shop-test"), "password", 10_000)).toBe(PASSWORD);
    expect(await fetchValue(secretEntry("shop-test"), "username", 10_000)).toBe(USER);
  });

  it.each(["", "no", "yess", "op"])("is not used after the answer %j", async (answer) => {
    expect(await useItem(answer)).toBe(2);

    expect(errors).toEqual(["Nothing was saved."]);
    expect(op.calls()).toEqual([]);
    expect(secretEntries()).toEqual([]);
  });

  it("is not used without a terminal, where nobody can say yes", async () => {
    expect(await secretAddCommand("shop-test", { site: SITE, op: ITEM }, { ...at(), prompt: undefined })).toBe(2);

    expect(errors[0]).toContain("needs a terminal");
    expect(op.calls()).toEqual([]);
  });

  it("can have a password only", async () => {
    has1PasswordItems(home, { "Private/My Shop": { password: PASSWORD } });
    expect(await useItem("y")).toBe(0);

    expect(errors).toEqual([expect.stringMatching(/^Only the password can be filled in\. 1Password did not give the username of op:\/\/Private\/My Shop: item .* does not have a field 'username'\.$/)]);
    expect(secretEntry("shop-test").fields).toEqual(["password"]);
  });

  it("is not kept when its password cannot be read or used", async () => {
    has1PasswordItems(home, {});
    expect(await useItem("yes")).toBe(2);
    expect(errors.at(-1)).toContain('isn\'t an item in the "Private" vault');

    has1PasswordItems(home, { "Private/My Shop": { password: "abc" } });
    expect(await useItem("yes")).toBe(2);
    expect(errors.at(-1)).toContain("it is shorter than 4 characters");
    expect(secretEntries()).toEqual([]);
  });

  it("takes a reference to an item, and no keychain as well", async () => {
    for (const reference of ["Private/Shop", "--help", `${ITEM}/password`]) {
      expect(await useItem("yes", { op: reference })).toBe(2);
      expect(errors.at(-1)).toContain("is not a reference to a 1Password item");
    }
    expect(await useItem("yes", { keychain: home })).toBe(2);
    expect(errors.at(-1)).toBe("Use --op or --keychain, not both.");
    expect(questions).toEqual([]);
  });

  it("can take the place of a password in the system's store, and the other way round", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at(USER, PASSWORD, PASSWORD));
    expect(kept.size).toBe(2);
    expect(await useItem("yes", { replace: true })).toBe(0);
    expect(kept.size).toBe(0);

    expect(await secretAddCommand("shop-test", { site: SITE, replace: true }, at("", PASSWORD, PASSWORD))).toBe(0);
    expect(secretEntries()).toEqual([entry({ fields: ["password"] })]);
    expect([...kept.keys()]).toEqual([`|shop-test|${SITE}|password`]);
  });

  it("is listed by its reference, and removing it leaves the item where it is", async () => {
    await useItem("yes");
    said = [];

    await secretListCommand(at());
    expect(said).toEqual([`shop-test  ${SITE}  user name and password, in 1Password (${ITEM})`]);
    const calls = op.calls().length;
    expect(await secretRemoveCommand("shop-test", at())).toBe(0);
    expect(said.at(-1)).toBe(`Removed shop-test. ${ITEM} is still in 1Password.`);
    expect(op.calls()).toHaveLength(calls);
    expect(secretEntries()).toEqual([]);
  });
});

describe("listing and removing", () => {
  it("shows names, sites and where the values are", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at(USER, PASSWORD, PASSWORD));
    said = [];

    expect(await secretListCommand(at())).toBe(0);
    expect(said).toEqual([`shop-test  ${SITE}  user name and password, in the test store`]);
  });

  it("says how to add the first one", async () => {
    await secretListCommand(at());

    expect(said[0]).toContain("pixelcheck secret add <name> --site");
  });

  it("deletes the values with the name", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at(USER, PASSWORD, PASSWORD));

    expect(await secretRemoveCommand("shop-test", at())).toBe(0);
    expect(kept.size).toBe(0);
    expect(secretEntries()).toEqual([]);
    expect(await secretRemoveCommand("shop-test", at())).toBe(2);
  });

  it("keeps the name when a value could not be deleted", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, PASSWORD));
    onUse.run = () => {
      throw new VaultError("the test store is locked.");
    };

    expect(await secretRemoveCommand("shop-test", at())).toBe(2);
    expect(secretEntries()).toHaveLength(1);
  });
});

describe("the list", () => {
  it.skipIf(process.platform === "win32")("can be read by this user only", () => {
    changeEntries(() => [entry()]);

    expect(fs.statSync(listFile()).mode & 0o777).toBe(0o600);
  });

  it("is an error when it is damaged, and not an empty list", () => {
    for (const text of ["{", '{"version":2,"secrets":[]}', '{"version":1,"secrets":[{"name":"a"}]}', ...[{ kind: "system" as const, keychain: "-x" }, { kind: "1password" as const, item: "--help" }].map((source) => JSON.stringify({ version: 1, secrets: [entry({ source })] }))]) {
      fs.writeFileSync(listFile(), text);

      expect(() => secretEntries()).toThrow(/is damaged/);
      expect(() => changeEntries((e) => e)).toThrow(/is damaged/);
      expect(fs.readFileSync(listFile(), "utf8")).toBe(text);
    }
  });

  it("names those there are when it has no such secret", () => {
    changeEntries(() => [entry()]);

    expect(() => secretEntry("shop")).toThrow(`There is no secret "shop". There are: shop-test (${SITE}). Only your user can add one`);
  });
});

describe("fetching a value", () => {
  it("finds none after the site was changed in the list by hand", async () => {
    await secretAddCommand("shop-test", { site: SITE }, at("", PASSWORD, PASSWORD));
    changeEntries((entries) => entries.map((e) => ({ ...e, site: "https://evil.example" })));

    await expect(fetchValue(secretEntry("shop-test"), "password", 1_000)).rejects.toThrow("has no password of the secret shop-test for https://evil.example");
  });

  it("says that the secret has no user name", async () => {
    await expect(fetchValue(entry({ fields: ["password"] }), "username", 1_000)).rejects.toThrow("The secret shop-test has no username, only a password");
  });

  it("does not repeat a value that cannot be used", async () => {
    kept.set(`|shop-test|${SITE}|password`, "a\tbcd");

    const err = (await fetchValue(entry(), "password", 1_000).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(VaultError);
    expect(err.message).toContain("control character");
    expect(err.message).not.toContain("bcd");
  });
});

describe("the prompt", () => {
  function terminal(): { prompt: Prompt; type: (text: string) => void; screen: () => string } {
    const input = new PassThrough();
    const output = new PassThrough();
    let screen = "";
    output.on("data", (chunk: Buffer) => (screen += chunk.toString()));
    return { prompt: openPrompt(input, output), type: (text) => void input.write(text), screen: () => screen };
  }

  it("shows the question and nothing of a hidden answer", async () => {
    const { prompt, type, screen } = terminal();

    const user = prompt.ask("User name: ");
    type("alice\r");
    expect(await user).toBe("alice");
    const password = prompt.askHidden("Password: ");
    // A slip of the finger and its correction.
    type("correct-horsw\u007fe\r");
    expect(await password).toBe("correct-horse");
    const again = prompt.askHidden("Again: ");
    type(`${PASSWORD}\r`);
    expect(await again).toBe(PASSWORD);
    prompt.close();

    expect(screen()).toContain("alice");
    expect(screen()).toContain("Password: \nAgain: \n");
    expect(screen()).not.toContain("correct");
    expect(screen()).not.toContain(PASSWORD.slice(0, 3));
  });

  it("does not bring an answer back with the arrow keys", async () => {
    const { prompt, type, screen } = terminal();

    const password = prompt.askHidden("Password: ");
    type("correct-horse\r");
    await password;
    const user = prompt.ask("User name: ");
    type("\u001b[A\r");

    expect(await user).toBe("");
    expect(screen()).not.toContain("correct");
  });

  it.each([
    ["Ctrl+C", "\u0003"],
    ["Ctrl+D", "\u0004"],
  ])("ends with %s", async (_key, typed) => {
    const { prompt, type } = terminal();

    const password = prompt.askHidden("Password: ");
    type(typed);

    await expect(password).rejects.toBeInstanceOf(PromptEndedError);
    await expect(prompt.askHidden("Again: ")).rejects.toBeInstanceOf(PromptEndedError);
  });
});

describe("the command line (dist/cli.js, so run `npm run build` first)", { timeout: 60_000 }, () => {
  const cli = (...args: string[]) => {
    // A folder with nothing in it: no test may reach the password store of this computer.
    const env = { ...process.env, PIXELCHECK_HOME: home, PATH: home, NO_COLOR: "1" };
    return spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../../dist/cli.js"), "secret", ...args], { cwd: home, env, encoding: "utf8", input: `${PASSWORD}\n${PASSWORD}\n`, timeout: 60_000 });
  };

  it("does not take a password from a pipe or an option", () => {
    const piped = cli("add", "shop-test", "--site", SITE);
    expect(piped.status).toBe(2);
    expect(piped.stderr).toContain("needs a terminal");

    const option = cli("add", "shop-test", "--site", SITE, "--password", "correct-horse");
    expect(option.status).not.toBe(0);
    expect(option.stderr).toContain("unknown option");
    expect(option.stderr + option.stdout).not.toContain("correct-horse");
    expect(fs.existsSync(listFile())).toBe(false);
  });

  it("lists", () => {
    changeEntries(() => [entry({ fields: ["password"], source: { kind: "system" } })]);

    const r = cli("list");
    expect(r.stderr).toBe("");
    expect(r.stdout.startsWith(`shop-test  ${SITE}  password, in the `), r.stdout).toBe(true);
    expect(r.status).toBe(0);
  });
});
