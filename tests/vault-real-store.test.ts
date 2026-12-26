/**
 * The real password store of the system: what goes in comes out again.
 *
 * Only with PIXELCHECK_TEST_PASSWORD_STORE=1, which the CI workflow sets.
 * Elsewhere it would use the password store of whoever runs the tests. With
 * it, a store that cannot be reached is a failure and not a skipped test.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { systemKeychain, VALUE_MAX_BYTES, type Keychain, type KeychainItem } from "../src/core/vault/keychain.js";
import { PASSWORD } from "./helpers/find-secret.js";

const LIMIT = 60_000;

describe.skipIf(process.env.PIXELCHECK_TEST_PASSWORD_STORE !== "1")("the password store of this system", { timeout: 5 * LIMIT }, () => {
  const item: KeychainItem = { secret: `ci-${randomBytes(4).toString("hex")}`, site: "https://test.example.com", field: "password" };
  let keychain: Keychain;
  let dir: string;

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-store-test-")));
    if (process.platform !== "darwin") {
      keychain = systemKeychain();
      return;
    }
    // A keychain of its own, named in every command. With another home folder, the user's list of keychains is out of reach.
    vi.stubEnv("HOME", dir);
    const file = path.join(dir, "test.keychain-db");
    execFileSync("/usr/bin/security", ["create-keychain", "-p", "scratch", file]);
    keychain = systemKeychain({ file });
  }, LIMIT);

  afterAll(async () => {
    await keychain.remove(item, LIMIT);
    if (process.platform === "darwin") execFileSync("/usr/bin/security", ["delete-keychain", path.join(dir, "test.keychain-db")]);
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }, LIMIT);

  it("has nothing under a name that was not used", async () => {
    expect(await keychain.get(item, LIMIT)).toBeUndefined();
    await keychain.remove(item, LIMIT);
  });

  it.each([
    ["a plain value", "correct-horse-example"],
    ["quotes, backslashes and signs", PASSWORD],
    ["spaces at both ends and other alphabets", " \u043f\u0430\u0440\u043e\u043b\u044c \u5bc6\u7801 \u{1F511} "],
    ["the longest value", "x".repeat(VALUE_MAX_BYTES)],
  ])("gives back what it was given, in the place of what was there: %s", async (_what, value) => {
    await keychain.set(item, value, LIMIT);

    expect(await keychain.get(item, LIMIT)).toBe(value);
    expect(await keychain.get({ ...item, site: "https://other.example.com" }, LIMIT)).toBeUndefined();
  });

  it("deletes it", async () => {
    await keychain.set(item, "correct-horse-example", LIMIT);
    await keychain.remove(item, LIMIT);

    expect(await keychain.get(item, LIMIT)).toBeUndefined();
  });
});
