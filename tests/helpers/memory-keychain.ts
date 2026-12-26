/**
 * A password store in memory, to put in place of the system's:
 *
 *   vi.mock("../src/core/vault/keychain.js", async (original) => ({
 *     ...(await original<typeof import("../src/core/vault/keychain.js")>()),
 *     systemKeychain: (await import("./helpers/memory-keychain.js")).memoryKeychain,
 *   }));
 *
 * Any test that lets PixelCheck store or fetch a secret in this process has
 * to: on macOS it would otherwise use the keychain of whoever runs it.
 */
import type { Keychain, KeychainItem } from "../../src/core/vault/keychain.js";

/** What is in it, by `file|secret|site|field`. */
export const kept = new Map<string, string>();

/** Runs before each use. Let it throw to make the store fail. */
export const onUse: { run?: (action: "set" | "get" | "remove", item: KeychainItem) => void | Promise<void> } = {};

export function memoryKeychain({ file }: { file?: string } = {}): Keychain {
  const key = ({ secret, site, field }: KeychainItem): string => [file ?? "", secret, site, field].join("|");
  return {
    name: file === undefined ? "the test store" : `the test store ${file}`,
    set: async (item, value) => {
      await onUse.run?.("set", item);
      kept.set(key(item), value);
    },
    get: async (item) => {
      await onUse.run?.("get", item);
      return kept.get(key(item));
    },
    remove: async (item) => {
      await onUse.run?.("remove", item);
      kept.delete(key(item));
    },
  };
}
