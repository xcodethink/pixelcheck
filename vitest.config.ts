import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Timeouts are set for the slowest environment this package supports, not
    // for a maintainer's machine.
    //
    // Measured across 40 CI runs before this was added: every Windows failure
    // in that window was "Test timed out in 5000ms" (12 occurrences), an
    // install-layer EPERM during npm cleanup (8), or the missing MSVC
    // toolchain that the better-sqlite3 pin has since fixed (2). Not one was a
    // cross-process race, which is what ci.yml had been citing as the reason
    // Windows could not gate a merge.
    //
    // The tests hitting that limit are not slow. tests/reporter-trends.test.ts
    // runs its 51 cases in 57ms locally and timed out at 5000ms on a Windows
    // runner — roughly ninety times slower, which is what writing files on a
    // GitHub Windows image with a virus scanner in the path costs.
    //
    // Raising this only changes behaviour for a test that would otherwise have
    // failed, so the cost is bounded to how long a genuinely hung test takes to
    // report. Keeping the limit tight elsewhere preserves that signal where the
    // filesystem is not the bottleneck.
    testTimeout: process.platform === "win32" ? 20_000 : 5_000,
    hookTimeout: process.platform === "win32" ? 20_000 : 10_000,
    // Exclude nested git worktrees so `npm test` doesn't double-count their
    // test files. Worktrees live under .claude/worktrees/ by convention.
    //
    // tests/integration/file-lock-race.test.ts is excluded because it needs
    // the stricter `pool: forks` config; it runs via `npm run test:integration`
    // (vitest.integration.config.ts).
    //
    // tests/integration/playwright/** is excluded because it uses
    // @playwright/test (separate test runner with its own assertion API);
    // it runs via `npm run test:integration:playwright` (playwright.config.ts).
    //
    // tests/integration/agent-loop-e2e.test.ts and signals-e2e.test.ts launch
    // real chromium via Playwright. The default `npm test` ci.yml matrix
    // (4 OS × 3 Node = 12 configs) does NOT install chromium — adding
    // `npx playwright install` × 12 would 12x the install cost. They run
    // via `npm run test:integration` from integration.yml, which already
    // installs chromium once on Ubuntu. See vitest.integration.config.ts.
    //
    // This exclude list and the include list in vitest.integration.config.ts
    // are both maintained by name. A new chromium-launching file has to be
    // added to both: leave it out of this one and the twelve-config matrix
    // tries to launch a browser it has no binary for, which passes locally
    // on any machine that has one installed.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.claude/worktrees/**",
      "tests/integration/file-lock-race.test.ts",
      "tests/integration/jobs-killed-writer.test.ts",
      "tests/integration/jobs.test.ts",
      "tests/integration/playwright/**",
      "tests/integration/agent-loop-e2e.test.ts",
      "tests/integration/caller-audit.test.ts",
      "tests/integration/caller-judged.test.ts",
      "tests/integration/signals-e2e.test.ts",
      "tests/integration/whitebox-collector.test.ts",
      "tests/integration/whitebox-act-redaction.test.ts",
      "tests/integration/performance-collector-integration.test.ts",
      "tests/integration/report-xss.test.ts",
      "tests/integration/input-redaction.test.ts",
      "tests/integration/stagehand-primitive-open.test.ts",
      "tests/integration/open-failure-closes-browser.test.ts",
      "tests/integration/dom-summary-visibility.test.ts",
      "tests/integration/lazy-load-scroll-bound.test.ts",
      "tests/integration/dom-summary-content.test.ts",
      "tests/integration/dom-summary-controls.test.ts",
      "tests/integration/dom-summary-frames.test.ts",
      "tests/integration/dom-summary-unread.test.ts",
      "tests/integration/dom-summary-under-tsx.test.ts",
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
      "tests/integration/net-guard-local-setups.test.ts",
      "tests/integration/cli-network-guard.test.ts",
      "tests/integration/run-without-key.test.ts",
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
      "tests/integration/page-checks-under-tsx.test.ts",
      "tests/integration/lazy-scroll-before-full-page.test.ts",
      "tests/integration/whitebox-storage-bounds.test.ts",
      "tests/integration/console-errors-once.test.ts",
      "tests/integration/capture-consistency.test.ts",
      "tests/integration/inline-image.test.ts",
      "tests/integration/temp-dirs-after-kill.test.ts",
      "tests/integration/mcp-client-gone.test.ts",
      "tests/integration/browser-sessions.test.ts",
      "tests/integration/session-process-end.test.ts",
      "tests/integration/step-commands.test.ts",
      "tests/integration/mcp-sessions.test.ts",
      "tests/integration/session-sites.test.ts",
      "tests/integration/saved-login.test.ts",
      "tests/integration/handoff.test.ts",
      "tests/integration/evidence-export.test.ts",
      "tests/integration/fill-secret.test.ts",
      "tests/integration/tool-screenshot-masking.test.ts",
      "tests/integration/dom-summary-shown.test.ts",
      "tests/integration/dom-summary-names.test.ts",
      "tests/integration/dom-summary-legibility.test.ts",
      "tests/integration/scripted-without-agent.test.ts",
      "tests/integration/act-step-once.test.ts",
      "tests/integration/check-steps.test.ts",
      "tests/integration/test-runner.test.ts",
      "tests/integration/test-runner-browsers.test.ts",
      "tests/integration/mcp-run-tests.test.ts",
      "tests/integration/mocks.test.ts",
      "tests/integration/record.test.ts",
      "tests/integration/save-test.test.ts",
    ],
    // cassette tests (tests/integration/llm-cassettes.test.ts) self-
    // skip when neither AUDIT_E2E_REPLAY=1 nor AUDIT_E2E_RECORD=1 is
    // set — they ship in the default suite as one "skipped" line during
    // `npm test`, but only execute via `npm run test:e2e:replay` /
    // `test:e2e:record` (see package.json scripts).
    // Setup runs before each test file: disables the result cache
    // globally so primitive tests don't accidentally persist or
    // hit cache from prior runs. The cache tests opt-in by clearing
    // the env var locally + using temp SQLite paths.
    // setup-offline-dns.ts: no test resolves a name through real DNS.
    setupFiles: ["./tests/setup.ts", "./tests/setup-offline-dns.ts"],
    // coverage instrumentation. Run with `npm run test:coverage`
    // (writes ./coverage report) or `npm run test:coverage:check`
    // (enforces global thresholds — fails CI if regressed).
    // Thresholds are intentionally conservative for v1; lifted as
    // phases land. See ADR-017.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      // Schemas + thin re-export entry are pure type contracts already
      // exercised through schema.test.ts / consumer tests; counting them
      // against coverage thresholds dilutes the signal on real logic.
      exclude: [
        "src/cli.ts",
        "src/index.ts",
        "src/mcp/server.ts",
        "src/core/types.ts",
        "src/core/result-schema.ts",
        // Vendored stealth-core has its own tests at the upstream source;
        // counting it here would dilute the auditor's own coverage signal.
        // See ADR-032.
        "src/vendor/**",
        "src/**/*.d.ts",
      ],
      thresholds: {
        // Global floor — all files combined. Ratcheted per phase
        // commit per ADR-017's contract ("raise the floor by at least
        // the gain it just produced"). Floor sits a few points below
        // current baseline so natural week-to-week fluctuation doesn't
        // trip the gate, but a real regression does.
        //
        // History:
        // Phase 1 entry (pre-tests): 51 / 45 / 54 / 52 → floor 50/45/50/50
        // Phase 1 close (12 modules):  57 / 51 / 60 / 58
        // Phase 2 critic:              58 / 51 / 61 / 59 → floor 55/50/55/55
        // Phase 2 llm:                 60 / 53 / 62 / 60 → floor 58/52/58/58
        // Phase 2 instruction-mutator: 61 / 54 / 63 / 61 → floor 59/53/59/59
        // Phase 2 reporter-spa:        61 / 54 / 63 / 62 → floor unchanged
        //     (sub-1pt gain — ADR-017 contract bumps only on ≥ 1pt gains;
        //     keeps headroom for natural fluctuation)
        //   remaining phases were sub-1pt or non-coverage work; floor unchanged
        // Phase 3 recorder:            67 / 59 / 71 / 68 → floor 60/54/60/60
        //     (recorder.ts 0% → 82.82% stmt; +1.40 project gain)
        // Phase 3 reporter:      70 / 61 / 74 / 71 → floor 61/55/61/61
        //     (reporter.ts 0% → 99.11% stmt; +2.82 project gain)
        // Phase 3 computer-use: 72 / 63 / 75 / 73 → floor 62/56/62/62
        //     (computer-use.ts 2.4% → 92.07% stmt; +2.34 project gain; +1pt)
        // Phase 3 runner:       74 / 64 / 77 / 75 → floor 63/57/63/63
        //     (runner.ts 0.7% → 86.92% stmt; +2.09 project gain; +1pt)
        // Phase 3 handlers:     78 / 67 / 80 / 79 → floor 64/58/64/64
        //     (handlers/index.ts 0.4% → 90.04% stmt; +3.43 project gain; +1pt)
        // Phase 3 agent-loop:   81 / 69 / 81 / 82 → floor 65/59/65/65
        //     (agent-loop.ts 0.4% → 77.35% stmt; +2.86 project gain; CROSSED 80%
        //      on stmt/funcs/lines; floor raised 60/54/60/60 → 65/59/65/65)
        //   follow-up + vendor exclude:  81 / 69 / 81 / 82 → floor 66/60/66/66
        //     (agent-loop +8 tests for criterion verification dispatcher /
        //      screenshot catch / micro-replan escalate; agent-loop 77.35→88.46%;
        //      vendor exclude per ADR-032 keeps coverage signal focused)
        //   2026-06-02: the floor had drifted to ~13-15pts
        //     below the actual baseline (79.1 / 67.64 / 80.67 / 80.59), so a
        //     large regression wouldn't trip it — defeating the gate. Re-set
        //     to ~5pts below actual, restoring ADR-017's "a few points below"
        //     intent (catches a real regression; still absorbs local/CI variance).
        //   MCP-tool, observer and benchmark tests: MCP
        //     tools 5-10%→20-94%, observer dashboards/doctor 0/22%→100%,
        //     get_last_report/see→94%. Baseline rose to 81.1 / 69.8 / 82.86 /
        //     82.67; ratchet the floor +2 (keeping the same ~5-6pt gap).
        //   Error paths, limits and odd input, the cost and network guards
        //     first: 83.86 / 75.48 / 84.95 / 85.84 → 87.53 / 81.19 / 87.11 /
        //     89.00, and 86.55 / 80.57 / 86.26 / 88.08 with the background
        //     program and saved passwords, which are tested with a browser.
        //     The floor is now one point below what the run reaches. Of the
        //     untested branches, 1,421 run inside a web page, where Node
        //     cannot count them; the browser suite tests that code.
        //     `npm run test:coverage:all` counts both runs.
        statements: 85,
        branches: 79,
        functions: 85,
        lines: 87,
      },
    },
  },
});
