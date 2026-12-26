/**
 * Resolve the PixelCheck data home directory with backward-compat
 * support for the v0.x `AUDIT_HOME` env var.
 *
 * Why this module exists (E1 — closes the deprecation-cycle gap left
 * by ADR-033):
 *
 * The PixelCheck rebrand promised that v0.x users with explicit
 * `AUDIT_HOME` set would NOT break (ADR-033 §Backwards-compat). To make
 * good on that promise programmatically we:
 *
 *   1. Read `PIXELCHECK_HOME` first (the v1+ canonical env var).
 *   2. Fall back to `AUDIT_HOME` (silent compat) — but emit a one-shot
 *      deprecation warning to stderr so v0.x users see it once per
 *      process and have a chance to migrate.
 *   3. Otherwise default to `~/.pixelcheck/`.
 *
 * Sunset: the target was v2.0, and `AUDIT_HOME` is still read in 4.x.
 * Removing it is a breaking change, so it goes in a future major release,
 * not a patch or minor (per docs/DEPRECATION-POLICY.md).
 *
 * The warning is emitted at most once per Node process to avoid
 * flooding logs in long-running MCP server sessions.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getLogger } from "./logger.js";

const log = getLogger("home-dir");

const DEFAULT_DIR = ".pixelcheck";

let warned = false;

/**
 * Resolve the PixelCheck data home directory.
 *
 * Order of precedence:
 *   1. `PIXELCHECK_HOME` env var (v1+ canonical)
 *   2. `AUDIT_HOME` env var (v0.x legacy — emits a one-shot deprecation warning)
 *   3. `~/.pixelcheck/`
 */
export function pixelcheckHome(): string {
  const v1 = process.env.PIXELCHECK_HOME;
  if (v1 && v1.length > 0) return v1;

  const v0 = process.env.AUDIT_HOME;
  if (v0 && v0.length > 0) {
    if (!warned) {
      warned = true;
      log.warn(
        {
          env_var: "AUDIT_HOME",
          replacement: "PIXELCHECK_HOME",
          sunset_release: "a future major release (was v2.0)",
          policy: "docs/DEPRECATION-POLICY.md",
        },
        "AUDIT_HOME is deprecated. It was due to be removed in v2.0 and is " +
          "still read; it will be removed in a future major release. " +
          "Migrate by setting PIXELCHECK_HOME=$AUDIT_HOME (or unsetting " +
          "AUDIT_HOME to use the default ~/.pixelcheck/).",
      );
    }
    return v0;
  }

  return path.join(os.homedir(), DEFAULT_DIR);
}

/**
 * Test seam — reset the once-per-process warning latch so unit tests
 * that exercise the deprecation path can verify it fires correctly.
 * Intentionally NOT exported via src/index.ts so it's not part of the
 * public API.
 */
export function _resetDeprecationWarningForTests(): void {
  warned = false;
}

/**
 * Files PixelCheck writes into its data directory that can hold page
 * content, extracted data, spend history or an API key.
 */
const PRIVATE_FILE = /^(?:(?:result-cache|plan-cache|memory)\.db(?:-wal|-shm)?|cost-ledger(?:\.held)?\.json|consent\.json|prune-stamp\.json|\.env)$/;

/** Per-call artifact folders (screenshots, page text, extracted data), the judgements, the audits and the jobs. */
const PRIVATE_DIRS = new Set(["sees", "acts", "extracts", "judges", "compares", "diagnoses", "judgements", "audits", "jobs"]);

/**
 * True when neither `PIXELCHECK_HOME` nor `AUDIT_HOME` is set, so the data
 * directory is the one PixelCheck chose and owns outright.
 */
export function isDefaultPixelcheckHome(): boolean {
  return !process.env.PIXELCHECK_HOME && !process.env.AUDIT_HOME;
}

export interface SecureHomeOptions {
  /**
   * Whether `home` is PixelCheck's own default directory. Only then is the
   * directory itself tightened: a directory named by an environment variable
   * may be shared with other files, so only PixelCheck's own entries in it
   * are changed.
   */
  isDefaultLocation?: boolean;
}

/**
 * Make PixelCheck's data directory readable by its owner only.
 *
 * Earlier versions created the directory and its databases with the
 * process umask, typically 0755 and 0644, so other users on the same
 * machine could read cached page content and the spend ledger. This
 * removes group and other access from the directory (when it is the
 * default one) and from the files and folders PixelCheck itself writes
 * there. Anything else in the directory is left as it is.
 *
 * Symbolic links are never followed, entries owned by another user are
 * never touched, and a missing directory is not created. Does nothing on
 * Windows, where access is governed by ACLs rather than mode bits.
 *
 * Best effort: an entry that cannot be changed is skipped. Returns the
 * paths whose permissions were changed, and logs one warning listing them.
 */
export function securePixelcheckHome(
  home: string = pixelcheckHome(),
  opts: SecureHomeOptions = {},
): string[] {
  if (process.platform === "win32") return [];
  const isDefaultLocation = opts.isDefaultLocation ?? isDefaultPixelcheckHome();
  const uid = process.getuid?.();
  const changed: string[] = [];

  const tighten = (p: string, want: number, kind: "file" | "dir"): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (kind === "file" ? !st.isFile() : !st.isDirectory()) return;
    if (uid !== undefined && st.uid !== uid) return;
    const current = st.mode & 0o777;
    if ((current & 0o077) === 0) return;
    try {
      fs.chmodSync(p, current & want);
      changed.push(p);
    } catch {
      // Not ours to change after all (read-only filesystem, race); skip.
    }
  };

  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(home).isDirectory()) return [];
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }

  if (isDefaultLocation) tighten(home, 0o700, "dir");
  for (const entry of entries) {
    const p = path.join(home, entry.name);
    if (entry.isFile() && PRIVATE_FILE.test(entry.name)) tighten(p, 0o600, "file");
    else if (entry.isDirectory() && PRIVATE_DIRS.has(entry.name)) tighten(p, 0o700, "dir");
  }

  if (changed.length > 0) {
    log.warn(
      { paths: changed },
      "PixelCheck data was readable by other users on this machine; it is now owner-only.",
    );
  }
  return changed;
}
