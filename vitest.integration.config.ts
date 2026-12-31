/**
 * Integration test config.
 *
 * Runs tests that need stricter process isolation than vitest's default
 * `pool: "threads"` provides. Currently scoped to the cross-process
 * file-lock race test; future entries (e.g., real-Chromium fixtures) will
 * be added here.
 *
 * Pool selection:
 *   - `pool: "forks"` gives each test file its own fresh Node process.
 *     Required for tests that `spawn` child processes — under the default
 *     threads pool, sibling worker threads share scheduling primitives
 *     and child processes contend, causing ~10-15% flake rate observed
 *     pre-T1.
 *   - `singleFork: true` further serialises forks for the rare cases
 *     where multiple integration files exist; avoids cross-fork resource
 *     contention.
 *   - `fileParallelism: false` is a redundancy belt — even if multiple
 *     test files exist, they run sequentially. Cheap insurance.
 *
 * To run:
 *   npm run test:integration
 */

import { defineConfig } from "vitest/config";
import unitConfig from "./vitest.config.js";

// Counted exactly as in the unit run, or the two could not be merged. The
// floor is for the unit run; this suite alone reaches only a part of the code.
const { thresholds: _unitFloor, ...coverage } = unitConfig.test!.coverage!;

export default defineConfig({
  test: {
    // Tests that need the forks pool (cross-process spawn isolation) plus
    // the chromium-launching e2e tests that aren't safe to run on every
    // ci.yml matrix config (chromium binary install cost). The integration
    // workflow installs chromium once on Ubuntu before invoking this config.
    include: [
      "tests/integration/file-lock-race.test.ts",
      "tests/integration/jobs-killed-writer.test.ts",
      "tests/integration/jobs.test.ts",
      "tests/integration/agent-loop-e2e.test.ts",
      "tests/integration/signals-e2e.test.ts",
      "tests/integration/whitebox-collector.test.ts",
      "tests/integration/whitebox-act-redaction.test.ts",
      "tests/integration/whitebox-storage-bounds.test.ts",
      "tests/integration/tool-screenshot-masking.test.ts",
      "tests/integration/performance-collector-integration.test.ts",
        // This list is an allowlist, not a glob: a new file added under
        // tests/integration/ is silently not run until it appears here.
        "tests/integration/report-xss.test.ts",
        "tests/integration/input-redaction.test.ts",
        "tests/integration/stagehand-primitive-open.test.ts",
        "tests/integration/open-failure-closes-browser.test.ts",
        "tests/integration/dom-summary-visibility.test.ts",
        "tests/integration/dom-summary-content.test.ts",
        "tests/integration/dom-summary-controls.test.ts",
        "tests/integration/dom-summary-frames.test.ts",
        "tests/integration/dom-summary-unread.test.ts",
        "tests/integration/dom-summary-under-tsx.test.ts",
        "tests/integration/dom-summary-shown.test.ts",
        "tests/integration/dom-summary-names.test.ts",
        "tests/integration/dom-summary-legibility.test.ts",
        "tests/integration/act-fill-readback.test.ts",
        "tests/integration/act-operations.test.ts",
        "tests/integration/see-zoom.test.ts",
        "tests/integration/zoom-keeps-page.test.ts",
        "tests/integration/act-targets.test.ts",
        "tests/integration/see-refs.test.ts",
        "tests/integration/block-page.test.ts",
        "tests/integration/act-dialogs.test.ts",
        "tests/integration/act-waits-after-step.test.ts",
        "tests/integration/page-replaced-while-read.test.ts",
        "tests/integration/act-step-timeouts.test.ts",
        "tests/integration/goto-after-error-page.test.ts",
        "tests/integration/sensitive-field-names.test.ts",
        "tests/integration/lcp-breakdown.test.ts",
        "tests/integration/persona-network-speed.test.ts",
        "tests/integration/har-scrub.test.ts",
        "tests/integration/screenshot-size.test.ts",
        "tests/integration/error-replies.test.ts",
        "tests/integration/default-wait.test.ts",
        "tests/integration/default-wait-content.test.ts",
        "tests/integration/primitives-real-browser.test.ts",
        "tests/integration/compare-fast-capture.test.ts",
        "tests/integration/page-not-answering.test.ts",
        "tests/integration/dropped-connection.test.ts",
        "tests/integration/mcp-failure-replies.test.ts",
        "tests/integration/audit-without-ffmpeg.test.ts",
        "tests/integration/mcp-stdio-see.test.ts",
        "tests/integration/net-guard.test.ts",
        "tests/integration/other-browsers.test.ts",
        "tests/integration/net-guard-loopback.test.ts",
        "tests/integration/net-guard-flood.test.ts",
        "tests/integration/net-guard-command-line.test.ts",
        "tests/integration/cli-network-guard.test.ts",
        "tests/integration/run-without-key.test.ts",
        "tests/integration/net-guard-local-setups.test.ts",
        "tests/integration/mcp-page-text.test.ts",
        "tests/integration/cancel-browser.test.ts",
        "tests/integration/unit-deadline-launch.test.ts",
        "tests/integration/mcp-cancel.test.ts",
        "tests/integration/mcp-arg-check.test.ts",
        "tests/integration/console-flood.test.ts",
        "tests/integration/mcp-page-status.test.ts",
        "tests/integration/mcp-sigterm.test.ts",
        "tests/integration/close-hung-browser.test.ts",
        "tests/integration/close-hung-stagehand.test.ts",
        "tests/integration/lazy-load-scroll-bound.test.ts",
        "tests/integration/page-checks-under-tsx.test.ts",
        "tests/integration/lazy-scroll-before-full-page.test.ts",
        "tests/integration/console-errors-once.test.ts",
        "tests/integration/capture-consistency.test.ts",
        "tests/integration/inline-image.test.ts",
        "tests/integration/caller-audit.test.ts",
        "tests/integration/caller-judged.test.ts",
        "tests/integration/temp-dirs-after-kill.test.ts",
        "tests/integration/mcp-client-gone.test.ts",
        "tests/integration/browser-sessions.test.ts",
        "tests/integration/session-process-end.test.ts",
        "tests/integration/step-commands.test.ts",
        "tests/integration/scripted-without-agent.test.ts",
        "tests/integration/act-step-once.test.ts",
        "tests/integration/check-steps.test.ts",
        "tests/integration/mcp-sessions.test.ts",
        "tests/integration/test-runner.test.ts",
        "tests/integration/test-runner-browsers.test.ts",
        "tests/integration/mcp-run-tests.test.ts",
        "tests/integration/session-sites.test.ts",
        "tests/integration/saved-login.test.ts",
        "tests/integration/handoff.test.ts",
        "tests/integration/evidence-export.test.ts",
        "tests/integration/fill-secret.test.ts",
        "tests/integration/mocks.test.ts",
        "tests/integration/record.test.ts",
        "tests/integration/save-test.test.ts",
    ],
    // Forks pool — fresh Node process per file, one file at a time.
    pool: "forks",
    fileParallelism: false,
    // Generous timeout: cross-process tests spawn ~3 children each running
    // 20-25 iterations with ~1-2 ms hold per iteration; combined with
    // file-lock acquire/release wait time, individual test cases can
    // legitimately take 30-60s on a busy machine.
    testTimeout: 90_000,
    hookTimeout: 30_000,
    // Same setup as default suite (result-cache disable etc.) so the
    // integration tests share the same module-level state expectations.
    setupFiles: ["./tests/setup.ts"],
    coverage,
  },
});
