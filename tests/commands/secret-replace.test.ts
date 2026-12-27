/** `pixelcheck secret add --replace`: which of the old values go, and what is said when one cannot. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PromptEndedError, type Prompt } from "../../src/commands/hidden-prompt.js";
import { secretAddCommand, secretRemoveCommand, terminalPrompt, type SecretCommandIo } from "../../src/commands/secret.js";
import { _forgetKnownSecretsForTests } from "../../src/core/known-secrets.js";
import { VaultError } from "../../src/core/vault/errors.js";
import { secretEntries } from "../../src/core/vault/store.js";
import { kept, onUse } from "../helpers/memory-keychain.js";

vi.mock("../../src/core/vault/keychain.js", async (original) => ({
  ...(await original<typeof import("../../src/core/vault/keychain.js")>()),
  systemKeychain: (await import("../helpers/memory-keychain.js")).memoryKeychain,
}));

const OLD = "https://old.example.com";
const NEW = "https://new.example.com";
const [first, second] = ["blue horse one", "blue horse two"];
let home: string;
let errors: string[];

/** A terminal at which `answers` are given in this order. */
function at(...answers: string[]): SecretCommandIo {
  const answer = async (): Promise<string> => {
    const next = answers.shift();
    if (next === undefined) throw new PromptEndedError();
    return next;
  };
  const prompt: Prompt = { ask: answer, askHidden: answer, close: () => undefined };
  return { out: () => undefined, err: (line) => errors.push(line), prompt: () => prompt };
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "secret-replace-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  errors = [];
  expect(await secretAddCommand("shop", { site: OLD }, at("alice@example.com", first, first))).toBe(0);
});
afterEach(() => {
  vi.unstubAllEnvs();
  kept.clear();
  onUse.run = undefined;
  _forgetKnownSecretsForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("a secret put in the place of another", () => {
  it("for the same site keeps the new values", async () => {
    expect(await secretAddCommand("shop", { site: OLD, replace: true }, at("bob@example.com", second, second))).toBe(0);
    expect([...kept.values()].sort()).toEqual([second, "bob@example.com"].sort());
  });

  it("without a user name leaves the old user name nowhere", async () => {
    expect(await secretAddCommand("shop", { site: OLD, replace: true }, at("", second, second))).toBe(0);
    expect([...kept.values()]).toEqual([second]);
    expect(secretEntries()[0]!.fields).toEqual(["password"]);
  });

  it("is saved, and the person is told, when an old value for another site cannot be deleted", async () => {
    onUse.run = (action, item) => {
      if (action === "remove" && item.site === OLD) throw new VaultError("the store is locked.");
    };
    expect(await secretAddCommand("shop", { site: NEW, replace: true }, at("", second, second))).toBe(0);
    expect(secretEntries()).toMatchObject([{ name: "shop", site: NEW }]);
    expect(errors).toEqual([`What was there before, for ${OLD}, could not be deleted: the store is locked.`]);
  });

  it("asks for a user name again when it cannot be used", async () => {
    expect(await secretAddCommand("shop", { site: OLD, replace: true }, at("a\u0007b", "bob@example.com", second, second))).toBe(0);
    expect(errors).toEqual(["It cannot be used: it has a line break or another control character in it."]);
    expect([...kept.values()]).toContain("bob@example.com");
  });
});

it("a fault of PixelCheck's own is not told as if the store had refused", async () => {
  onUse.run = () => {
    throw new TypeError("not a function");
  };
  await expect(secretRemoveCommand("shop", at())).rejects.toThrow(TypeError);
  await expect(secretAddCommand("shop", { site: NEW, replace: true }, at("", second, second))).rejects.toThrow(TypeError);
  expect(secretEntries()).toMatchObject([{ name: "shop", site: OLD }]);
});

it("there is a prompt only where both directions are a terminal", () => {
  const terminal = (input: boolean, output: boolean): void => {
    vi.stubGlobal("process", new Proxy(process, {
      get: (target, key) => (key === "stdin" ? { isTTY: input } : key === "stdout" ? { isTTY: output } : (Reflect.get(target, key) as unknown)),
    }));
  };
  try {
    terminal(true, true);
    expect(terminalPrompt()).toBeTypeOf("function");
    terminal(false, true);
    expect(terminalPrompt()).toBeUndefined();
    terminal(true, false);
    expect(terminalPrompt()).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
