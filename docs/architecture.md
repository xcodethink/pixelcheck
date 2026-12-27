# Architecture

## Layer cake

```
┌──────────────────────────────────────────────────────────────────┐
│  CLI (commander)  ──────────────────────────────────────────────  │
├──────────────────────────────────────────────────────────────────┤
│  Runner (concurrency, throttle, budget, lifecycle)                │
├──────────────────────────────────────────────────────────────────┤
│  Step handlers (visit / act / extract / observe / wait_for /     │
│    assert_visual / assert_dom / assert_a11y / check_email /      │
│    screenshot / computer_use / custom)                            │
├──────────────────────────────────────────────────────────────────┤
│  4-Layer Reliability Stack (act/extract/observe steps)            │
│  ├─ L1: Page Stability Gate  (network idle + DOM stable + hydration) │
│  ├─ L2: Instruction Mutation (rephrase / decompose / specify)    │
│  ├─ L3: Selector Hint        (direct Playwright fallback)        │
│  └─ L4: Auto Computer Use    (Sonnet lightweight / Opus critical)│
├──────────────────────────────────────────────────────────────────┤
│  Core services                                                    │
│  ├─ Audit browser      (Playwright; Stagehand attached if needed)│
│  ├─ Computer Use loop  (Playwright-backed action handlers)       │
│  ├─ Vision critic      (Claude vision + 5-dim scoring)           │
│  ├─ axe-core engine    (WCAG accessibility analysis)             │
│  ├─ Recorder           (video, HAR, console, sha256 screenshots) │
│  ├─ Visual diff        (odiff baseline regression)               │
│  ├─ History            (SQLite trend tracking + run comparison)   │
│  ├─ Email helper       (mail.tm temp inbox)                      │
│  ├─ LLM client         (Anthropic SDK + cost estimator)          │
│  ├─ Secrets            (cookie/Stripe injection + redaction)     │
│  └─ Throttle           (per-origin serial queue)                 │
├──────────────────────────────────────────────────────────────────┤
│  stealth-core          (vendored, see ADR-032)                   │
│  ├─ 9 device fingerprints (4 desktop / 2 tablet / 3 mobile)      │
│  ├─ 15 anti-detection JS patches                                 │
│  ├─ buildStealthLaunchOptions() — launch switches                │
│  └─ withRetry() — classification-based exponential backoff       │
├──────────────────────────────────────────────────────────────────┤
│  Playwright (chromium)                                           │
└──────────────────────────────────────────────────────────────────┘
```

## Lifecycle of one (persona × scenario) unit

1. **Resolve** — load persona YAML, scenario YAML, project config
2. **Resolve fingerprint** — pick a device profile matching `persona.ua_class` or `device_class`
3. **Decide whether the run needs Stagehand** — `src/core/needs-agent.ts`: a scenario with an `act`, `extract` or `observe` step, or an autonomous one, needs it; a `custom` step gets it when it is installed; nothing else does. When it is needed and not installed, the run stops here, before any browser opens
4. **Open the browser** — `src/core/browser/launch-context.ts` launches Chromium with Playwright for this unit: proxy, viewport, locale, timezone, user agent, video and HAR (the stealth switches and script only when `PIXELCHECK_STEALTH=1`). A debugging port is opened only when Stagehand is going to attach
5. **Attach Stagehand, only when the run needs it** — `src/core/stagehand-wrapper.ts` connects it to that browser over the debugging port. Both drive the same pages, so the cookies and page state are shared
6. **Hand both to the handlers** — `ctx.page` is the Playwright page; `ctx.stagehand` works only in a run that attached it
7. **Inject cookies** — admin cookies if scenario targets `/admin`
8. **Inject temp inbox** — if scenario has any `check_email` step, create a mail.tm inbox upfront
9. **Attach Recorder** — listen to `console`/`pageerror`/`requestfailed` on the page
10. **Execute steps** — for each step, dispatch to its handler with `StepContext`. Steps marked `critical_review: true` may escalate to Computer Use.
11. **Visual diff** — every screenshot is compared against the baseline (if `--baseline` is set)
12. **Critical fail** — if a critical step fails, abort the scenario early
13. **Aggregate** — collect critic scores, console errors, diff regressions
14. **Close** — stop tracing, close Stagehand if it was attached, close the browser, save video/HAR

## Why Stagehand is optional and attaches to our browser

Playwright records the video, the HAR and the console of every audit, so PixelCheck launches the browser itself and Stagehand joins it. Stagehand 3.x can join a running browser in one way, over Chromium's debugging port, and any program on the machine can connect to that port while it is open. So the port is opened only for a run that uses Stagehand; every other run is driven over a pipe.

Stagehand would also nearly double the size of the install, so it is an optional peer dependency. `src/core/agent-component.ts` is the one place that loads it: the copy next to PixelCheck first, then the one `pixelcheck install agent` put in `~/.pixelcheck/agent`. See [ADR-035](decisions/ADR-035-stagehand-v3-migration.md) for the bridge and [ADR-040](decisions/ADR-040-optional-natural-language-component.md) for making it optional.

## Browsers other than Chromium

`see` and `act` take `browser`. `src/core/browser/browser-name.ts` has the names and refuses what only Chromium can do (`refuseUnsupported`: natural-language steps, a persona's network speed, a session's `sites` and `profile`), so that a result is never about something else than what was asked for. `src/core/browser/other-browsers.ts` starts the others:

- **Never downloaded by a call.** `findBrowser` looks for the executable of the bundled Playwright's build; a missing one is an error that names `pixelcheck install <name>`.
- **A home folder of its own.** Both keep files outside their profile. Firefox reads and writes settings in the user's home whatever its profile is, so `HOME` and `CFFIXED_USER_HOME` name a new temporary folder (`pixelcheck-home-…`). It is deleted once the browser's process group has ended: Firefox says that it is gone about 0.3 s before that, and then still writes there. WebKit's network process is outside the group and ends a moment later, so the folder also waits for the browser's pipes to close. A folder whose owner was killed is deleted by the next server (`src/core/temp-dir.ts`). In a test run it is the runner's process that starts the browsers, so what it loads first does the same there (`src/core/test-runner/browser-folders.ts`).
- **Ends with its owner.** Preferences shorten the minute Firefox gives a stuck page when it closes, so that it ends within about two seconds after the process that started it is killed.

**Which pages WebKit opens.** The guard's proxy does not see every request of WebKit, so `src/core/net-guard/local-pages.ts` limits its tabs to pages of this machine and hosts in `PIXELCHECK_ALLOW_HOSTS`: an address elsewhere is refused before the browser starts, and a tab that goes elsewhere is stopped, or left when a redirect took it there. `page-sites.ts` has what this shares with the `sites` of a session. Only pages are limited, not what they load. On macOS WebKit sends a `ws://` WebSocket to the proxy as a plain request, where the other browsers open a tunnel; `proxy.ts` carries both, by the same rules. A synchronous `XMLHttpRequest` comes from WebKit without Fetch Metadata, so its `Origin`, or a `Referer` on the very site it asks, says that a page here sent it. And WebKit takes a chunked answer from a proxy for whole when the connection is only closed, so for WebKit the guard resets it when a site's answer is cut off (`resetWhenCut`).

What the browsers say differently is brought to Chromium's words, so that one page gives one result:

- `src/core/firefox-console.ts`: Firefox reports a failed request in the console once more in its own words, wraps script errors, and prints logged objects without their content.
- `src/core/webkit-console.ts`: WebKit reports a request that another site did not allow in up to three messages, one of them without the address. They become one entry.
- Both cancel the requests of a page that is left before they report the navigation, where Chromium does it afterwards. `console-errors.ts` takes an entry for one back when the navigation follows.
- `errorPageOf` in `browser-name.ts`: after a failed navigation a Firefox tab keeps the address and shows a page of its own; only the document tells. A WebKit tab keeps the page it had. A port that browsers do not open, WebKit refuses with only a console message, on which `src/core/goto-dropped.ts` ends the navigation.
- `src/core/net-guard/challenge.ts`: Firefox reports the guard's own password question (407) as an answer to the page's first request. It is left out of the console errors and the network log.
- `src/core/block-page.ts`: a page in WebKit cannot read the HTTP status it came with, so the tab's requests tell it.
- What a browser does not measure is `null` in `diagnostics.performance`, not 0.

`tests/integration/other-browsers.test.ts` compares what `see` returns for the same pages in each browser and in Chromium.

## How Computer Use is wired

Anthropic's Computer Use reference uses Xvfb + Linux desktop. We replace that with **Playwright-backed action handlers**:

```
Claude returns { action: "left_click", coordinate: [x, y] }
  → our handler scales [x, y] back to real viewport
  → page.mouse.click(realX, realY)
  → page.screenshot() → resize via sharp to scaled dims
  → return image to Claude
```

This means Computer Use shares the **same browser** as Stagehand — same cookies, same localStorage, same login state. No Docker, no Xvfb, no second browser. Code is in [src/core/computer-use.ts](../src/core/computer-use.ts).

The handler covers all 16 action types from `computer_20251124`: screenshot, left/right/middle/double/triple click, drag, mouse_move, type, key, hold_key, scroll, wait, mouse down/up, zoom.

## Concurrency model

- **Global**: `pLimit(concurrency)` controls how many units run in parallel (default 3)
- **Per-origin**: `OriginThrottle` ensures units targeting the same origin are serialized within that origin (so a 6-persona × 1-scenario run against your-app.com doesn't blast 6 requests/sec at the same WAF)
- **Budget**: a global `cost.value` accumulator stops new units from starting once the cap is exceeded
- **Cross-process**: shared mutable state — `cost-ledger.json`, `memory.db`, visual-diff baselines — is protected against races between parallel CLI / MCP processes. The cost ledger uses a `withFileLock` advisory lockfile around its read-modify-write; `AgentMemory.record` is one atomic SQLite upsert; visual baselines bootstrap via `linkSync` so the first writer wins. See [ADR-009](decisions/ADR-009-concurrency-safety.md).
- **Per-call cost isolation**: per-run cost-guard counters live in an `AsyncLocalStorage` scope. Each `runAudit` call and each MCP tool dispatch gets its own scope, so two parallel tool invocations in a single MCP server process keep independent run-USD caps.

## 4-Layer Reliability Stack

The reliability stack targets 98-99% step success rate (up from ~75% with Stagehand alone). Each layer only fires when the previous one failed without doing anything to the page:

```
Request arrives at handleAct()
  │
  ��── L1: waitForPageStable()           ← network idle + DOM stable + hydration
  │     Prevents operating on pages still loading/hydrating.
  │     Cost: 0. Latency: 0-8s (typically <1s).
  │
  ├── L2: stagehand.act(instruction)    ��� primary Stagehand semantic action
  │     If success → return
  │     If the error proves nothing was done → next layer
  │     Any other error → stop (see "When a layer may follow another")
  │
  ├── L3a: Selector Hint                ← direct Playwright click via step.selector_hint
  │     If selector_hint exists, a click is all the instruction asks
  │     for, and the element can be clicked → click → return
  │     Cost: 0. No LLM call.
  │
  ├── L3b: Instruction Mutation         ← rephrase/decompose/specify the instruction
  │     Uses DOM context to generate targeted variants.
  │     Tries each variant with Stagehand in order. A split instruction
  │     counts only when all its parts were done.
  │     Cost: ~$0.001 for the LLM rewrite; the local variants are free.
  │
  ├── L3c: Auto Selector                ← stagehand.observe(), then a click
  │     Only elements observe() names a click for.
  │
  └── L4: Computer Use                  ← autonomous pixel-level fallback
        Non-critical: Sonnet, 3 iterations (cheap, fast)
        Critical: Opus, 8 iterations (thorough)
        Cost: $0.01-0.15 per invocation.
```

**Expected reliability uplift:**

| Layer | Mechanism | Estimated Uplift |
|-------|-----------|-----------------|
| L1    | Page stability gate | +10% (eliminates timing failures) |
| L2    | Stagehand primary | baseline 75% |
| L3a   | Selector hint | +5% (when hints provided) |
| L3b   | Instruction mutation | +5% (rephrase/decompose) |
| L4    | Computer Use | +3-4% (catches remaining edge cases) |
| **Total** | | **~98-99%** |

### When a layer may follow another

Every layer after the first does the action again. If the first attempt did it and only then failed, that sends a form twice. So `src/core/act-fallback.ts` lets the next layer run only for an error that proves nothing was done: the element was not found or not visible, or Stagehand was not running. A timeout, a navigation, a lost connection and any error it does not know end the step with `ActMaybeAppliedError`, whose message starts with `timeout_maybe_applied`. The same holds for a rewritten instruction and for a click on a selector: once a click has been sent, a failure ends the step.

When Stagehand answers `success: false`, the step ends as well, because some of the reported actions may have run.

The two selector layers can only click, so they run only for an instruction that a click carries out in full. Everything else goes to the layers that read the instruction.

### Execution method tracking

Every `StepResult` now includes an `execution_method` field:
- `"stagehand"` — primary path succeeded
- `"selector_hint"` — Layer 3a or 3c, a direct Playwright click
- `"instruction_mutation"` — Layer 3b rephrased instruction succeeded
- `"computer_use"` — Layer 4 autonomous fallback

The CLI prints a reliability breakdown after each run.

## axe-core Accessibility Audit

The `assert_a11y` step type injects [axe-core](https://github.com/dequelabs/axe-core) into the page and runs WCAG analysis:

```yaml
- id: a11y-homepage
  type: assert_a11y
  standard: wcag2aa
  exclude: [".cookie-banner", ".third-party-widget"]
  max_violations: 0
  impact_filter: [critical, serious]
```

This complements the Vision Critic:
- **axe-core** catches rule-based WCAG violations (ARIA attributes, contrast ratios, form labels, keyboard navigation, alt text)
- **Vision Critic** catches visual accessibility issues (text too small, buttons too close, layout confusion, poor visual hierarchy)

Violations are converted to the auditor's Issue format with severity mapping:
- `critical` (axe) → `critical` (issue)
- `serious` (axe) → `high` (issue)
- `moderate` (axe) → `medium` (issue)
- `minor` (axe) → `low` (issue)

An accessibility dimension score is automatically computed and added to the critic results.

## Historical Trend Tracking

Every audit run is saved to `reports/history.db` (SQLite via better-sqlite3):

```
reports/
├── history.db                  ← persistent trend database
├── 2026-04-11_143022_manual/   ← individual run artifacts
└── 2026-04-12_091500_manual/
```

**Schema:** `audit_runs` (summary stats), `dimension_scores` (per-unit per-dimension), `issues_history` (all issues).

**CLI commands:**
- `pixelcheck history` — show recent runs in a table
- `pixelcheck diff <runA> <runB>` — compare two runs (score deltas, new/resolved issues)
- `pixelcheck run --min-score 7.5` — quality gate (fail build if score < threshold)

**HTML report integration:** when trend data exists, the report includes an SVG sparkline chart showing overall score across the last 20 runs, plus a history table.

## Failure handling

| Failure type | Action |
|---|---|
| `act()` throws | Cascade through 4-layer reliability stack; mark fail only if all layers exhausted |
| Network 4xx | Don't retry, mark fail |
| Network 5xx / timeout | Retry with exponential backoff (`stealth-core/retry.ts`) |
| Bot challenge page detected | Retry (caller can swap fingerprint) |
| Critical step fails | Abort the scenario |
| Scenario crashes | Add a critical issue, mark fail |
| Critic returns malformed JSON | Add a low-severity warning, don't crash |
| Computer Use loop hits max iterations | Return whatever finalText was last seen |
| axe-core critical violations | Mark step as fail |
| axe-core serious violations | Mark step as warn |

## Reports

Three formats from one source of truth, plus persistent history:

- `audit.json` — machine-readable, for CI parsers, dashboards, history
- `audit.html` — dark theme, embedded screenshots, per-scenario sections, score chips, issue lists, SVG trend chart
- `summary.md` — terminal-friendly, for git commit messages, Slack pastes
- `history.db` — SQLite database for trend tracking across runs

All report formats pass through the redaction layer (`secrets.redactDeep`) before being written. The HTML report automatically includes trend data when the history database contains >= 2 runs for the project.

## MCP Server

`src/mcp/` exposes the auditor as a Model Context Protocol server over stdio. Any MCP-aware client (Claude Code, Cursor, Cline, Continue, Zed agent) can drive audits without leaving its workflow.

**Module layout** (see [ADR-010](decisions/ADR-010-mcp-tool-registry.md)):

| File | Responsibility |
|---|---|
| `server.ts` | Transport lifecycle, secret bootstrap, ALL_TOOLS catalog, ListTools mapping, CallTool dispatcher (`makeCallToolHandler`: builds each call's context, wraps the call in `withCostRun` + try/catch, adds the server's notices). |
| `registry.ts` | `ToolDefinition` record, `ToolCallContext` (what a handler gets besides its arguments) + `ToolRegistry` class (register / get / has / list / size / describe). Side-effect-free, trivially unit-testable. |
| `result.ts` | `ToolResult` shape (text blocks, or text and image blocks for a tool that declares it) + `textResult` / `errorResult` / `stampedTextResult`. Last one stamps `schema_version`, runs `validateResult` per [ADR-007](decisions/ADR-007-result-schema-versioning.md), and passes the result through `reply-shape.ts`. |
| `tool-groups.ts` | The groups of tools and which of them `PIXELCHECK_TOOLS` leaves on. The registry, the server instructions and `list_capabilities` ask it. |
| `page-args.ts` | Input-schema entries that several page tools take. `see` describes them; the others take them undescribed and say where to look, which keeps `tools/list` short. |
| `reply-shape.ts` | The one place that decides which fields of a result a reply leaves out, and `PIXELCHECK_REPLY=v4`, which leaves none out. Library results and files are whole. |
| `helpers.ts` | `requireString` (argument coercion) + `resolvePersona` (id → persona with sensible fallback). |
| `tools/<name>.ts` | One file per tool. Exports a `ToolDefinition` with `name` / `description` / `inputSchema` / `kind` / optional `resultSchema` / `handler`. |

**Tool kinds** (used today by the catalog, surfaced by `list_capabilities`):

- **preset** — composed pipelines. Today: `audit_url` (full audit) and `explore_url` (goal-driven run), each done by a model or, without a key, by the calling AI (`src/core/caller-audit/`), and `run_tests` (the project's own Playwright tests, see [running-tests.md](running-tests.md)).
- **primitive** — single-capability building blocks. Today: `see` (see [ADR-011](decisions/ADR-011-see-primitive.md)), `act` (see [ADR-012](decisions/ADR-012-act-primitive.md)), `extract` (see [ADR-013](decisions/ADR-013-extract-primitive.md)), `judge` + `compare` (see [ADR-014](decisions/ADR-014-judge-and-compare-primitives.md)).
- **meta** — introspection / discovery. Today: `list_personas`, `list_scenarios`, `list_capabilities` (see [ADR-016](decisions/ADR-016-mcp-self-describe.md)), `get_last_report`, `calibrate_critic`, `job_status` and `job_cancel` (long calls, below).

**Adding a new tool**:

1. Drop a file under `src/mcp/tools/<name>.ts` exporting a `ToolDefinition`.
2. Push it into `ALL_TOOLS` in `server.ts`, and its name into a group in `tool-groups.ts`. Its description names only tools of `core` and of its own group.

That's it — `tools/list` and the dispatcher both pick it up automatically. No switch-case edit, no inline JSON Schema in `server.ts`.

**What a handler receives.** `handler(args, ctx?)`. Through the server, `ctx` is always set: `signal` (aborted when the client cancels the call or the connection closes), `sendProgress(progress, total?, message?)` (sends `notifications/progress` only when the client asked for progress, drops a report that does not grow, never fails the call), `clientInfo` (the client's name and version from `initialize`), `requestId`, and `deadline` (when the call must be finished by, in `performance.now()` milliseconds: the call's time limit, below, for `see`, `act`, `extract`, `judge`, `compare` and `diagnose`; `Infinity` otherwise, because MCP clients do not say how long they will wait). Tests and the CLI call handlers without it, so a handler treats it as optional.

**Cancellation.** The dispatcher runs each call inside a call scope (`src/core/call-scope.ts`, an `AsyncLocalStorage` like the cost guard's per-call counters) that holds `ctx.signal`, so code deep in a call reacts to a cancel without the signal being passed through every function:

- `launchWithBrowserAutoInstall` launches no browser once the call is cancelled, and ties each browser it launches to the call: a cancel while Chromium is still starting kills its process group (looking again every 100 ms until the browser process appears or the launch settles), so a launch that hangs fails at once instead of at Playwright's launch timeout; after the launch, a cancel closes the browser, and if it has not closed within 500 ms its process group is killed (`src/core/browser/close-on-cancel.ts`; macOS and Linux, where Playwright makes Chromium a group leader; the group is found by a `--pixelcheck-launch-id` switch added to the launch).
- The Anthropic client (and the Ollama provider) fetch through `callScopedFetch`: a request made after the cancel never starts and one in flight is aborted.
- `withResultCache` does not store a result computed by a cancelled call.
- `audit_url` and `explore_url` write no report for a cancelled run.

The SDK does not send a reply to a cancelled request, so whatever a cancelled handler returns is dropped.

**Time limit.** A call to `see`, `act`, `extract`, `judge`, `compare` or `diagnose` runs under a limit for the whole call (`src/mcp/call-time-limit.ts`), the sum of three parts. The page waits its arguments allow: `timeout_ms` (default 30 s) for each page it opens, twice when `wait_for` is a CSS selector, since the element is waited for after the load (`compare` opens two pages; `judge`, or a `compare` side, opens none when it has a usable capture, which wins over `url`), and in `act` each step's own wait (its `timeout_ms` on the step types that use it, otherwise the call's; a `wait` step's `ms`). The time each model request the call can make may take within its own limits: `PIXELCHECK_LLM_TIMEOUT_MS` (default 120 s) for each of the 3 attempts the client makes (`LLM_MAX_RETRIES` + 1) and 8 s for each wait between them, 376 s by default. `see` makes 2 requests with a `goal` and none without, `judge` 1, `diagnose` 2 (visual scoring and the diagnosis), `extract` 2 (Stagehand's extraction and its completeness check), `compare` 3 (each side's judge and the comparison; 1 in `fast` mode), and `act` 1 for each `note` step and 4 for each `act` step (Stagehand's action, a second one for an action done in two steps, and a new try after each that fails). Stagehand's requests have no timeout of their own and are given the same time. And 120 s for starting and closing the browser, settling and reading the page, and the screenshots: the reads of a page that keeps a script running, each limited to 10 s, used to add up with nothing limiting their sum. A slow model answer that would have arrived within its own limits therefore still does. Every call therefore has a limit: before anything else reads them, the dispatcher puts the numbers a caller gives within a range (`src/mcp/bounded-args.ts`: `timeout_ms` 100 ms to 10 minutes, a `wait` step 0 to 60 s, each side of the viewport 200 to 4,000 px) and the reply names the ones it changed. The limit starts once the call has its place in the queue below, and aborts the call's signal, so it stops the call as a cancel does; the reply is an error that gives the limit and how it was made up. Once the signal aborts, by the limit or a cancel, the dispatcher waits at most 10 s for the handler (`STOPPED_WORK_WAIT_MS`), then replies and gives back the call's place: work still waiting on something the cancel cannot reach, such as a model request Stagehand makes itself, ends in the background. An audit unit stopped by its own deadline is waited for the same way.

**Long calls.** `run_tests`, and `audit_url`, `explore_url` and `diagnose` when a model does the work, reply after 45 seconds with a job id if they are not done (`src/mcp/job-calls.ts`), and the same work goes on: nothing is started a second time, and its cost run, network guard, place in the queue and time limit stay. Only its cancel signal is the job's own from the start; until the first reply the client's cancel is passed on to it. What the work reports about itself (`src/core/jobs/progress.ts`) goes into `~/.pixelcheck/jobs/<id>/state.json`, written to a draft and renamed. The process that runs the job is the only one that writes it. When that process is gone, which each reader checks by its pid and start time, the reader marks the job `interrupted`; it is not run again. A cancel from another process is a file next to the record.

**Page calls at once.** The dispatcher runs at most four calls to tools that launch a browser (`requires.browser`: `see`, `act`, `extract`, `judge`, `compare`, `diagnose`, `audit_url`, `explore_url`, `doctor`) at once (`src/mcp/page-call-queue.ts`). Further calls wait and start in the order they arrived, one each time a running call ends, whether it returned or threw. A call holds one place whatever it opens: `compare` opens two browsers on one place, because a place per browser could leave two `compare` calls each holding one and waiting for a second. A call cancelled while it waits leaves the queue with `CallCancelledError` and never reaches its tool. The wait comes before the handler, so the limits a tool sets (`timeout_ms`, an audit unit's deadline) start when the call starts. Other tools never wait.

**Image replies.** `ToolResult` holds text blocks by default. A tool that can reply with an image declares `ToolDefinition<ToolContent>` and returns `ToolResult<ToolContent>`; the dispatcher and the notice helpers pass either kind through unchanged, adding their notices as text blocks after the tool's own.

**Page text is fenced.** In the replies of `see`, `act`, `extract`, `judge`, `compare` and `diagnose`, every string a page controls is wrapped as `<<<UNTRUSTED:token from origin>>>…<<<END:token>>>` (`src/mcp/page-text.ts`): the title, `dom.headings`, `dom.summary` (which carries `placeholder`, `aria-label`, `title` and image `alt` values), `dom.text_excerpt`, console messages and their locations, the title and text of popups (with the popup's own origin), cookie names and storage keys, and the part of an error message the page or a model wrote. What a model wrote about the page (notes, step reports, verdicts, findings, summaries) is fenced too; `compare`'s verdicts on the pair name both origins. `url_final`, request URLs, popup addresses and `extract`'s `data` are left as they are, and the instructions name them as page data. It is the fence the audit prompts already use (`src/agent/untrusted-content.ts`) plus the page's origin. The token is random and new for every reply, and `<<<UNTRUSTED` / `<<<END` inside page text is rewritten (`<<<END-REDACTED:…`) so it cannot close the fence. Empty strings stay empty and the JSON shape is unchanged. Only MCP replies are fenced; the primitives, the library and the CLI return plain strings. The server's `instructions` describe the fence. This helps a model keep page text as data; it is not a boundary.

**Argument check.** Before a call runs, the dispatcher checks its arguments against the tool's `inputSchema` (`src/mcp/arg-check.ts`, Ajv against a copy of the schema in which every object rejects fields it does not declare, except `capture`, which takes a whole earlier result; `tools/list` still sends the schema unchanged). It also applies two rules a schema cannot state: a viewport is applied only when both sides are non-zero numbers, and a `wait_for` that is not `load`, `domcontentloaded` or `networkidle` is used as a CSS selector. The arguments are never changed. For the original tools the call runs exactly as before, and the reply gains one text block after the tool's own blocks and before the server's notices that names each argument the tool could not use and why (`fullPage` is not a parameter, `"false"` is not a boolean, one side of a viewport, a misspelt `networkIdle`). A tool that sets `strictArgs` is refused instead when its arguments break the schema; new tools set it.

The `ListTools` response only emits the spec-compliant `{ name, description, inputSchema }` subset; `kind`, `resultSchema`, `cacheable`, `costEstimateUsd`, `sideEffects` and `requires` stay on the registry. The `list_capabilities` meta tool is the proper exit for those richer fields (see [ADR-016](decisions/ADR-016-mcp-self-describe.md)). `tests/mcp-registry.test.ts` enforces that every declared `resultSchema` matches a JSON Schema in [docs/schemas/](schemas/), `network_egress ⇔ apiKeys non-empty`, `browser ⇒ navigation`, the cacheable matrix is preserved, and the cost band is well-formed (`min ≤ typical ≤ max ≥ 0`, unit ∈ {`per_call`, `per_step`, `per_persona_scenario`}). A tool can never ship without consistent metadata.

Per-tool dynamic imports keep the cold-start path lean: heavy modules (`runner`, `reporter-spa`, `calibration/runner`, `history`) are only loaded when their tool is invoked. `list_personas` / `list_scenarios` cost a couple of milliseconds.

### Network guard

The URL guard (`src/core/url-guard.ts`) refuses non-http(s) schemes and classifies a host as loopback, private, link-local, shared (100.64/10), unspecified or cloud metadata. `assertSafeUrlResolved`, which the eight URL tools call, also judges a host name by the addresses it resolves to (`src/core/net-guard/judge.ts`): a metadata address refuses it under every setting; otherwise the first address that passes is used. `localhost`, a literal 127.0.0.0/8 address and `[::1]` are opened by default (`isExplicitLoopback`); other spellings of this machine are refused unless, for a `*.localhost` name, an allow entry names it with its port (then behind the chain rules below); `PIXELCHECK_ALLOW_PRIVATE=1` opens private networks, not this machine, and `PIXELCHECK_BLOCK_LOOPBACK=1` refuses all of them. Link-local addresses open only for an entry naming the address; `PIXELCHECK_ALLOW_PRIVATE` does not open them.

What the page does after that goes through the network guard (`src/core/net-guard/`, ADR-038). The dispatcher runs each tool call in a guard scope (an `AsyncLocalStorage`) holding the policy read from the environment (`PIXELCHECK_ALLOW_PRIVATE`, `PIXELCHECK_ALLOW_HOSTS`, `PIXELCHECK_BLOCK_LOOPBACK`, `PIXELCHECK_UPSTREAM_RESOLVES`, `PIXELCHECK_USE_SYSTEM_PROXY`, `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`). When the page factory or the audit session launcher finds a scope, it starts a guard proxy for that browser context: an HTTP proxy in this process on 127.0.0.1, a random port, with a user name and password made up for it. Every plain request and every `CONNECT` tunnel (https, wss, and ws, which Chromium also tunnels) is judged before it is made, and the proxy connects to the address it judged, directly or through an `http://` or `socks5://` upstream proxy (as a tunnel to that address, plain http included, so the upstream cannot resolve the name again; a name this machine cannot resolve is not sent; `PIXELCHECK_UPSTREAM_RESOLVES=1` sends the upstream names instead). Refused requests are recorded in the scope; the dispatcher adds a notice listing them to the reply and closes every proxy the call started. Outside a scope (the library, `--no-guard`, tests that drive a browser directly) no proxy is started.

Loopback that no setting allows goes through chain rules in the proxy instead of a plain refusal. Each explicit navigation (the tool's `url` in `openGuardedPage`, an `act` goto step, a scenario's visit, an explore run's start) calls `beginChain` on its context's proxy (`registerGuard` / `beginChainFor` in `scope.ts`), which remembers the loopback origin it names, as `scheme:port`. A plain request to an explicit loopback host passes when its `Sec-Fetch-Site` is `same-origin` or `same-site`, when its `Origin` is an explicit loopback host (a local page under the other spelling, such as `localhost` calling `127.0.0.1`), or when it is a top-level document navigation (`none` or `cross-site`) back to a remembered origin; anything else, including a request without Fetch Metadata, is refused. A `CONNECT` tunnel to loopback is answered first and decided on its first bytes: TLS passes only to a remembered `https` origin, a WebSocket handshake by its `Origin`, and a plain request by the same rules. Non-explicit spellings and names that resolve to loopback never get chain rules.

**Runs.** `pixelcheck run`, `explore` and `benchmark` have the guard too (`src/core/net-guard/run-guard.ts`); `runAudit` and `runBenchmark` have it when `netGuard` is `auto` or `on`. `RunGuard.prepare` finds out whether it can be used: the proxy must be an `http://` one, and the system's own network settings must name none (`system-proxy.ts`), since a browser with a proxy of its own no longer uses that one. When it cannot, `auto` runs the unit without a guard and notes why, and `on` throws before anything starts. `RunGuard.run` gives each unit (a scenario with a persona, a benchmark task) a scope of its own, closed when the unit ends; inside an MCP call the call's scope is used instead. The policy of such a scope carries the addresses the user wrote for the unit (`written`, collected by `src/core/written-urls.ts` and `writtenRules`), each open on its port to every request, metadata excepted. A `${store.x}` that chooses the host is what a page or an email gave, so it is not among them, and a visit to it begins no chain. In a run, every name that leads to this machine goes by the chain rules, not only the explicit spellings, so a page at `myapp.test` can call `localhost:4000`; plain http to such a name carries no Fetch Metadata, so there the `Origin` decides. A request the chain rules would refuse for want of an `Origin` (an image, a link, a redirect to another local server under another name) is held for up to a second while the proxy asks `SeenRequests` (`seen-requests.ts`), which `registerGuard` feeds from the context's `request` events: it passes when every redirect on its way was on this machine and so was the page its `Referer` names. An `https` port here opens the same way, by host and port. A top-level page such a request opens is remembered like a `beginChain` origin, so a sign-in elsewhere can come back to it. The address check before a run (`src/core/url-preflight.ts`) asks through the same guard (`probe.ts`), which judges each redirect. What a unit was refused becomes `network_guard` in `audit.json`, is shown by every report and the terminal, and is left out of the page's own errors (`refusedBy` in `scope.ts`).

**Custom handlers and folders.** A `custom` step's file is imported only when `allowCustomHandlers` is set (`--allow-custom-handlers`); otherwise the step fails with `CustomHandlerRefusedError` (`src/core/custom-handlers.ts`). Folders an MCP client names go through `assertFolderAllowed` (`src/mcp/allowed-folder.ts`).

### Primitives

Primitives live under `src/core/primitives/<name>.ts` and are intentionally **decoupled from `runAudit` and Stagehand**. They use raw Playwright, expose simple `(opts) => Promise<Result>` signatures, and integrate with the existing cross-cutting concerns (cost guard, schema versioning, concurrency safety) without dragging in scenario YAML, persona files, or the reporter pipeline.

The shipped primitives are:

- **`see`** — a one-shot navigation snapshot. See [ADR-011](decisions/ADR-011-see-primitive.md) for the design trade-offs (why no Stagehand, why `callVision` instead of `runCritic`, why per-call artefact subdirectories). The MCP-side wrapper in `src/mcp/tools/see.ts` translates snake-case JSON args into `SeeOptions`.
- **`act`** — execute a sequence of actions. Step kinds split into deterministic (`goto` / `click` / `fill` / `press` / `wait` / `wait_for` / `scroll` / `screenshot`) and AI-driven (`act` for natural-language Stagehand calls, `note` for one vision call). The engine auto-selects per call: pure-deterministic step lists run on raw Playwright (~1 s cold start, no LLM key needed), Stagehand only spins up if any step is `act`. See [ADR-012](decisions/ADR-012-act-primitive.md) for rationale (mixed-kind contract, auto engine, stop-on-error semantics, why no inline retry stack).
- **`extract`** — schema-bound structured extraction. Caller passes a JSON Schema (subset whitelist: object/array/string/number/integer/boolean/null + properties/required/items/enum/description/nullable; `oneOf`/`$ref`/`const` rejected with a precise path-locator error). The primitive converts to Zod internally, runs Stagehand's `page.extract()`, and returns matching `data` plus the same envelope as see/act. Single-engine: Stagehand only — there is no deterministic alternative for arbitrarily-shaped schema-bound extraction. Stagehand metrics are read post-call to compute USD cost via `estimateCost(model, deltaIn, deltaOut)` and feed `getCostGuard().recordUsage()` (closes the cost-tracking gap that `act`'s `act` step left open). See [ADR-013](decisions/ADR-013-extract-primitive.md) for rationale.
- **`judge`** — single-page rubric-driven critic. Captures (or accepts) a page snapshot, then runs ONE vision call against the chosen rubric(s) and returns per-criterion verdicts (0..10 score + rationale + evidence) plus severity-graded findings with on-screen locations. Rubrics are reified data in `src/core/critics/{aesthetic.ts,dark-pattern.ts}` — 8 aesthetic criteria + 12 dark-pattern criteria, plus caller-supplied `customCriteria`. Score direction is uniform (higher = better, even for dark-pattern criteria where 10 = no DP detected) so `overall_score` stays monotonic across mixed rubrics. Decoupled from `runCritic` (which is persona × scenario × dimension scoring) so it works without project setup. See [ADR-014](decisions/ADR-014-judge-and-compare-primitives.md) for rationale.
- **`compare`** — A/B comparison primitive built on top of `judge`. Default mode `double_blind` judges each side independently in parallel with the same rubric, then runs ONE synthesis vision call that sees both screenshots side-by-side with the prior judgements as context — 3 vision calls total (wall-clock ≈ 2 calls), free of anchoring bias (commercial UX-review practice from Nielsen Norman / Baymard). `fast` mode collapses to 1 vision call seeing both sides — cheaper but anchored. Embedded JudgeResult per side in double_blind mode enables future result-cache reuse (judge once, compare many times). See [ADR-014](decisions/ADR-014-judge-and-compare-primitives.md).

Adding a new primitive is a four-commit recipe: schema entry in `result-schema.ts` (+ `npm run schemas`), primitive module under `src/core/primitives/`, MCP tool wrapper under `src/mcp/tools/` with `kind: "primitive"`, ADR + CHANGELOG.

### Self-describe (`list_capabilities`)

`list_capabilities` is a `meta` tool that returns what `tools/list` does not carry: every shipped tool's kind, dependency declarations, result-schema title and cost band, plus the public env-var table and live cache state. The reply is compact JSON under 10,000 characters (a test holds it there); it leaves out each tool's description and input schema, which `tools/list` already sends, and the cacheability, side-effect set and cost notes, which stay on the registry.

**Static vs live.** Per-tool fields (`cost_estimate_usd`, `requires`) are static metadata declared on each `ToolDefinition` literal. The env table is a hand-curated list in `src/mcp/tools/list-capabilities.ts` covering every `AUDIT_*` / `LOG_*` / `ANTHROPIC_API_KEY` env var the codebase reads, plus `PIXELCHECK_ALLOW_PRIVATE`, `PIXELCHECK_ALLOW_HOSTS`, `PIXELCHECK_BLOCK_LOOPBACK`, `PIXELCHECK_SKIP_BROWSER_DOWNLOAD`, `PIXELCHECK_STEALTH` and `PIXELCHECK_HOME` — a completeness test in `tests/list-capabilities.test.ts` forces the set to stay in sync. The `cache.{enabled, ttl_ms_default, path}` block is read live from `process.env` so the report reflects the calling process's actual configuration.

**Privacy.** `requires.api_keys` declares a *static dependency* on env-var names; it does NOT probe whether each is currently set (would leak secret-presence to every caller). The env table follows the same rule: secret names appear, values never do. The result-cache file path *is* exposed because paths are not secrets — agents writing diagnostic / cleanup scripts genuinely need them. A planted-secret test in `tests/list-capabilities.test.ts` asserts that a fake `ANTHROPIC_API_KEY=sk-ant-FAKE-LEAK-SENTINEL-…` value never appears in output, while the *name* `ANTHROPIC_API_KEY` does.

**Naming.** Internal TypeScript uses camelCase (`costEstimateUsd`, `sideEffects`); the output JSON uses snake_case (`cost_estimate_usd`, `side_effects`) to match the rest of the MCP envelope conventions. The handler does the translation.

**Why not in `tools/list`.** Strict MCP clients may reject unknown fields on `Tool` records. The richer fields stay on the registry. See [ADR-016](decisions/ADR-016-mcp-self-describe.md) for the full design (including 8 alternatives rejected — runtime-presence probes, in-memory caching, HTTP content negotiation, etc.).

## Logging

All internal modules log through a structured logger built on [pino](https://github.com/pinojs/pino) (`src/core/logger.ts`).

Key properties:

- **Output stream**: stderr only — keeps stdout clean for CLI results and the MCP stdio protocol.
- **Format**: pretty-printed (colored, human-readable) when stderr is a TTY, JSON otherwise. So `pixelcheck run` in a terminal still shows readable progress, while CI pipelines and the MCP server emit machine-parseable JSON.
- **Module-scoped**: every module gets its own child logger via `getLogger("module.name")`. The `module` field is auto-attached to every log line.
- **Configurable via env**:
  - `LOG_LEVEL` — `trace|debug|info|warn|error|fatal|silent` (default `info`)
  - `LOG_PRETTY` — `1|true` force pretty, `0|false` force JSON, `auto` (default) decide by TTY
  - `LOG_FILE` — additionally tee logs to a file (created if missing)

The CLI rendering layer (`src/cli.ts`) is the **only** module that may use `console.*` directly — those calls are user-facing chalk-styled UX, not diagnostics. A regression check (`scripts/check-no-console.ts`, wired into `npm test`) fails the build if any other source file reintroduces `console.{log,error,warn,info,debug}`.

Sample log line (JSON mode):

```json
{"level":"info","time":"2026-04-26T01:23:45.678Z","pid":12345,"module":"runner","runId":"20260426_012345","units":3,"concurrency":2,"budgetUsd":3,"msg":"run started"}
```

### Redaction

Three layers protect against secret leakage in log output:

**Path-based** — well-known field names always get `[REDACTED]` regardless of value. Built into pino via the `redact.paths` option. Covers: `apiKey` / `api_key` / `password` / `token` / `secret` / `cookie` / `cookies` / `authorization` / `auth` / `anthropic_api_key` / `ANTHROPIC_API_KEY`, both at top level and one level deep (`*.apiKey`, etc.). Cheap — fast-redact under the hood.

**Value-based** — concrete secret strings registered at startup get substring-replaced anywhere they appear in any log payload, including inside the message string. Implemented as a `hooks.logMethod` interceptor that runs before pino composes the line.

**URL credentials and credential shapes** — the same interceptor passes every string through `redactText` (`src/core/url-redaction.ts`): URLs lose `user:pass@` and the values of token, signature, session and similar parameters, and JWTs, cloud and API keys are replaced wherever they appear. This needs no registration, so a page address with a reset token in it is redacted even though nobody knew the token in advance.

Bootstrap (in `cli.ts` and `mcp/server.ts`):

```ts
import { buildRedactPatterns } from "./core/secrets.js";
import { registerSecret } from "./core/logger.js";

dotenv.config();
for (const p of buildRedactPatterns([])) registerSecret(p);
```

`buildRedactPatterns([])` collects values from `ANTHROPIC_API_KEY`, `ADMIN_COOKIE`, `STRIPE_TEST_PUBLISHABLE_KEY`, `TEST_GOOGLE_*_PASSWORD`, `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN`, plus any patterns the project's `config.yaml` defines. Values shorter than 8 characters are ignored to avoid blanket-redacting common words.

The same `secrets.redactDeep()` already runs over every audit report (`audit.json` / `audit.html` / `summary.md`) before disk write, so reports never contain raw secrets either.

The CLI rendering layer (`src/cli.ts`) provides `safePrint` / `safeError` helpers that run the same redaction pass on user-facing console output for error messages that may interpolate `err.message` or other fields containing secret values.

## Cost Guard

Every Anthropic API call is intercepted by a process-wide cost guard (`src/core/cost-guard.ts`) that enforces two limits:

- **Per-run** — single audit / MCP tool invocation. Reset by `runAudit()` at run start and by the MCP `CallToolRequestSchema` dispatcher at the start of every tool call.
- **Per-day** — UTC-day total persisted to a JSON ledger (default `~/.pixelcheck/cost-ledger.json`, override via `AUDIT_COST_LEDGER_PATH`). Survives process restart and is shared across concurrent processes; every change is made under a lock file.

Hook pattern at every call site:

```ts
const hold = guard.checkBudget(planned);                // pre: throw if over, else hold the most it can cost
const response = await client.messages.create({ ... }); // the only thing that costs money
guard.recordUsage(model, in_tokens, out_tokens);        // post: add it to the ledger
hold.release();                                         // whatever happened: give back what was held
```

`chargedCall` in `core/charged-call.ts` does this. What is held is also written to `<ledger>.held.json` (`core/cost-holds.ts`), checked and written in one turn at the ledger's lock, so calls of several processes cannot pass the daily cap together. An entry whose process is gone was cut off: the next process books it as spent, at the most it could cost. An entry runs out after an hour. When the lock or the file cannot be used, a process holds only its own calls against each other and logs that once.

These call sites are wrapped this way: `core/llm.ts:callVision`, `core/computer-use.ts` beta loop, `core/instruction-mutator.ts:llmRewrite`, `agent/planner.ts` (`createPlan` + `microReplan`), `agent/navigator.ts:decideNextStep`. Convergence's visual criterion check inherits via `callVision`.

`BudgetExceededError` carries a `kind` (`run-usd` / `run-tokens` / `daily-usd` / `daily-tokens`), the `current` total, and the `limit`. The error message includes the exact env var name to override and the `AUDIT_COST_GUARD_DISABLED=1` bypass for CI / tests.

Ledger is stamped with `COST_LEDGER_SCHEMA_VERSION = "1.0.0"` (per ADR-007's SemVer rules) and auto-prunes entries older than 30 days at every write. A missing ledger file is a first run. A ledger file that is there but cannot be read or parsed (empty, cut off, not JSON) is never written over: `checkBudget` refuses with a `BudgetExceededError` whose message names the file and says that moving it aside starts a new ledger, whose total will not include the old file's spend. A file that fails to open is read again under the ledger lock first; if that fails too, the refusal gives the error code instead of that advice. When the ledger cannot be written (a full disk, a read-only folder), the process keeps the spend, counts it toward the daily cap, and adds it to its day in the ledger with the first write that works; it is lost only if the process ends before that, and one warning in the log says so.

A request that got no answer (no connection, a broken one, a time-out) has no usage to record. `core/llm.ts:noAnswerError` says so in the error: when the service may have charged for it, its cost is unknown and in no total.

This layer is independent of the runner's `budget_usd` setting, which is a unit-scheduling hint that stops *new* units from starting; the cost guard is a hard cap at the LLM-call boundary that also catches direct MCP tool calls and computer-use loops not orchestrated by the runner.

See ADR-008 for the full design rationale.

## Result Cache

Three primitives — `judge`, `extract`, `see` (when `goal` is set) — are wrapped with a persistent local cache (`src/core/result-cache.ts`). Same logical inputs return the prior result instantly with `cost_usd` zeroed and `cache.cost_saved_usd` populated, so repeat tool calls during AI reasoning loops cost $0.

**Key derivation.** `cacheKeyFor(primitive, inputs) = sha256(canonical-JSON({ primitive, inputs }))`. `canonicalJsonStringify` recursively sorts object keys before stringify (arrays preserve order). Each primitive defines `cacheKeyInputs(opts)` listing the fields that affect output (URL, schema, rubrics, persona / viewport / locale, model). Performance-only options (timeout, headless, artifactsRoot) are excluded so the same logical call hits cache regardless of how it was scheduled.

**Storage.** SQLite at `~/.pixelcheck/result-cache.db` (override `AUDIT_RESULT_CACHE_PATH`). One table `result_cache(key PK, primitive, value_json, schema_version, created_at)` with indexes on `created_at` (TTL prune) and `primitive` (diagnostics). WAL transition is file-locked per the follow-up pattern.

**TTL & invalidation.** Default 24h via `AUDIT_RESULT_CACHE_TTL_MS`. Entries written under a different `RESULT_SCHEMA_VERSION` are misses and pruned on read. Opportunistic prune at most once per opened DB per hour.

**A file that cannot be used.** The cache only saves time and money, so a call never fails because of it. Opening waits at most `CACHE_LOCK_WAIT_MS` (250 ms) for a lock another process holds, both for the lock around the switch to WAL and as SQLite's `busy_timeout`; these waits block the whole process. A file that cannot be opened or read is logged with its path (`filePath`) and the call runs without the cache, as the cost ledger does with its file. A file SQLite reports as not a database (`SQLITE_NOTADB`) or damaged (`SQLITE_CORRUPT*`), on opening or on a later read or write, is closed and renamed with its `-wal` and `-shm` files to `<file>.corrupt-<time>`, and the next open starts a new one. A file written by a newer version (`MigrationVersionError`) is left as it is. The plan cache and agent memory follow the same rules through `OptionalDatabase` (`src/core/db-fallback.ts`), with one warning per file in a process and the default 5 s lock wait. `history.db` is moved aside only when a run is saved; the HTML report leaves its trend chart out when the history cannot be read, and the commands that show the history stop with a `HistoryFileError` that names the file and says what to do.

**Atomic writes.** `INSERT ... ON CONFLICT(key) DO UPDATE` — one statement, SQLite serialises it; concurrent writers on the same key converge cleanly.

**Cache-aware result envelope.** `RESULT_SCHEMA_VERSION` 1.0.0 → 1.1.0. Each primitive envelope (`see` / `act` / `extract` / `judge` / `compare`) gained an optional `cache?: { hit, age_ms, key, cost_saved_usd? }` field. On hit, the envelope's `cost_usd` is set to 0 and the original cost moves to `cache.cost_saved_usd` so cost aggregators (e.g. `compare` summing two `judge` calls) do not double-count cached work.

**Bypass.** `AUDIT_RESULT_CACHE_DISABLED=1` (global), per-call `cache: false` (skip read + write), per-call `cacheBust: true` (skip read, persist new result). MCP tools surface these as `cache` / `cache_bust` / `cache_ttl_ms`.

**Not cached.** `act` (state-changing imperatives), `compare` directly (its `judge` sub-calls hit cache transparently), `audit_url` / `explore_url` (heavyweight, deferred).

See ADR-015 for the full design rationale.

## Test coverage

Unit tests run with `vitest`; coverage is provided by `@vitest/coverage-v8` and gated through `vitest.config.ts > coverage.thresholds`. `npm run test:coverage` writes a `./coverage/index.html` report; `npm run test:coverage:check` enforces the thresholds (CI gate). `npm run test:coverage:all` adds what the browser suite reaches in Node and writes one merged report; it is slow and not part of CI. Functions that run inside a web page are counted by neither.

**What's counted.** `src/**/*.ts` minus entry-points (`cli.ts` / `index.ts` / `mcp/server.ts`) and pure-type contracts (`core/types.ts` / `core/result-schema.ts`). The exclusions are tested through consumer paths (CLI subcommand smoke + MCP `tools/list` handshake + schema round-trip tests); counting them again would dilute the signal without telling us anything about logic correctness.

**Threshold ratchet.** Floors sit at or below the current global baseline. Each phase commit (see [ADR-017](decisions/ADR-017-coverage-tooling-and-m1-2-phase-1.md)) raises the floor by at least the gain it just produced, so the gate actively protects the gain rather than auto-deflating to whatever the latest test set produces.

**Coverage phase scope.** Phase 1 covered all small/utility modules — `scenario` / `config` / `throttle` / `url-preflight` / `image` / `persona` / `secrets` / `page-stability` / `visual-diff` / `notify` / `email` / `stagehand-wrapper` — to ≥ 80% on the testable surface. Phase 2 covers the LLM-heavy modules (`critic` / `llm` / `instruction-mutator`) via mocked Anthropic SDK. Phase 3 covers the orchestration layer (`runner` / `computer-use` / `reporter` / `agent-loop`) — these need substantial Playwright + Stagehand + history-DB mocking.
