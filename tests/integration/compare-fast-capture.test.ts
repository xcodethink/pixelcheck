/**
 * How `compare` in fast mode takes its screenshots, against real Chromium.
 *
 * Fast mode used to capture each side by running `judge` with a stand-in
 * model that answered `{}`. Two things went wrong with that:
 *
 *   - that judge result was stored in the result cache under the same key
 *     as a real `judge` of the page, so a real `judge` of the same page
 *     within the cache's lifetime got back a result with no scores and
 *     no model call;
 *   - once `judge` reports an unreadable reply as a failure, fast mode
 *     failed on every call.
 *
 * Fast mode now captures with `see`, which makes no model call and writes
 * nothing to the result cache.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { judge, resolveCriteria } from "../../src/core/primitives/judge.js";
import { compare } from "../../src/core/primitives/compare.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

const ENV_KEYS = ["AUDIT_RESULT_CACHE_PATH", "AUDIT_RESULT_CACHE_DISABLED"] as const;
const saved: Record<string, string | undefined> = {};

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "compare-fast-"));
  process.env.AUDIT_RESULT_CACHE_PATH = path.join(workspace, "result-cache.db");
  delete process.env.AUDIT_RESULT_CACHE_DISABLED;
  fixture = await startFixtureServer();
});

afterAll(async () => {
  await fixture?.close().catch(() => {});
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("compare in fast mode", () => {
  it("captures both sides without a judge, and a later judge of the page still asks the model", async () => {
    const url = `${fixture.url}/index.html`;
    const { criteria } = resolveCriteria({});

    let compareCalls = 0;
    const r = await compare({
      a: { url },
      b: { url },
      mode: "fast",
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
      _callVision: async () => {
        compareCalls++;
        return {
          text: JSON.stringify({
            per_criterion: criteria.map((c) => ({
              criterion_id: c.id,
              score_a: 6,
              score_b: 6,
              winner: "tie",
              rationale: "Same page.",
            })),
            overall_winner: "tie",
            summary: "Same page on both sides.",
          }),
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0.001,
        };
      },
    });
    expect(r.status).toBe("ok");
    expect(compareCalls).toBe(1);
    expect(r.side_a.screenshot).not.toBeNull();
    expect(r.side_b.screenshot).not.toBeNull();

    let judgeCalls = 0;
    const j = await judge({
      url,
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
      _callVision: async () => {
        judgeCalls++;
        return {
          text: JSON.stringify({
            verdicts: criteria.map((c) => ({ criterion_id: c.id, score: 8, rationale: "Fine.", evidence: [] })),
            findings: [],
            summary: "Looks fine.",
          }),
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0.002,
        };
      },
    });
    expect(j.status).toBe("ok");
    expect(judgeCalls).toBe(1);
    expect(j.verdicts).toHaveLength(criteria.length);
  }, 60_000);
});
