/**
 * Values that stay in 1Password, with a stand-in for its program `op`. The
 * real one needs an account, so no test here uses it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _forgetKnownSecretsForTests, withoutKnownSecrets } from "../src/core/known-secrets.js";
import { VaultError } from "../src/core/vault/errors.js";
import { checkItem, readFrom1Password } from "../src/core/vault/onepassword.js";
import { fetchValue, type SecretEntry } from "../src/core/vault/store.js";
import { PASSWORD } from "./helpers/find-secret.js";
import { has1PasswordItems, standIn, type StandIn } from "./helpers/password-programs.js";

const LIMIT = 10_000;
/** What the user changes it to. */
const LATER = [...PASSWORD].reverse().join("");

describe("the reference to an item", () => {
  it.each(["op://Private/Shop", "op://Private/My Shop (test)", "op://x7k2/9fq3abc", " op://Private/Shop/ "])("can be %j", (reference) => {
    expect(checkItem(reference)).toBe(reference.trim().replace(/\/$/, ""));
  });

  it.each(["Private/Shop", "op://Private", "op://Private/Shop/password", "op://Private//", "op://Private/Shop?attribute=otp", "op://Private/a\nb", "https://x.example/a/b", "--help"])(
    "cannot be %j",
    (reference) => {
      expect(() => checkItem(reference)).toThrow(VaultError);
    },
  );
});

describe.skipIf(process.platform === "win32")("reading from 1Password", () => {
  let dir: string;
  let op: StandIn;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-op-test-")));
    vi.stubEnv("PATH", dir);
    op = standIn(dir, "op");
    has1PasswordItems(dir, { "Private/Shop": { password: PASSWORD, username: "" }, "Private/Spaced": { password: " end " } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _forgetKnownSecretsForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gives the value as it is", async () => {
    expect(await readFrom1Password("op://Private/Shop", "password", LIMIT)).toBe(PASSWORD);
    expect(await readFrom1Password("op://Private/Spaced", "password", LIMIT)).toBe(" end ");
    expect(op.calls()[0]!.args).toEqual(["read", "--no-newline", "op://Private/Shop/password"]);
  });

  it("asks anew each time, and hides what it got from then on", async () => {
    const entry: SecretEntry = { name: "shop", site: "https://test.example.com", fields: ["password"], source: { kind: "1password", item: "op://Private/Shop" } };
    expect(await fetchValue(entry, "password", LIMIT)).toBe(PASSWORD);
    expect(withoutKnownSecrets(`it is ${PASSWORD}`)).toBe("it is [REDACTED]");

    has1PasswordItems(dir, { "Private/Shop": { password: LATER } });
    expect(await fetchValue(entry, "password", LIMIT)).toBe(LATER);
  });

  it("says why it could not, in the words of the program", async () => {
    await expect(readFrom1Password("op://Private/Gone", "password", LIMIT)).rejects.toThrow(
      '1Password did not give the password of op://Private/Gone: "Gone" isn\'t an item in the "Private" vault. Specify the item',
    );
    await expect(readFrom1Password("op://Private/Shop", "username", LIMIT)).rejects.toThrow("1Password did not give the username of op://Private/Shop: the field is empty.");
  });

  it("does not wait forever for the approval", async () => {
    op.answer("setTimeout(() => end(0, 'late'), 20_000)");
    await expect(readFrom1Password("op://Private/Shop", "password", 300)).rejects.toThrow(/1Password did not answer within 1 s\. It may be waiting for your user/);
  });

  it("is an error without the program, that says what to do", async () => {
    vi.stubEnv("PATH", path.join(dir, "empty"));
    await expect(readFrom1Password("op://Private/Shop", "password", LIMIT)).rejects.toThrow(/op is not on the PATH\. Install it/);
  });
});
