# Migration Guide

This file documents user-visible breaking changes and migration paths
between major releases. We follow [Semantic Versioning](https://semver.org/):
breaking changes only land in major version bumps.

---

## Table of contents

- [v4.x → v5.0.0](#v4x--v500)
- [v3.x → v4.0.0](#v3x--v400)
- [v2.x → v3.0.0](#v2x--v300)
- [v1.x → v2.0.0](#v1x--v200)
- [v0.3.x → v1.0.0](#v03x--v100)
- [General upgrade tips](#general-upgrade-tips)

---

## v4.x → v5.0.0

If an AI uses PixelCheck through MCP without an API key, there is nothing to
do but update and restart the client. What follows matters if you

- run scenarios, `explore` or `benchmark`, or use steps in words;
- use an API key;
- have scripts that read the replies;
- set `AUDIT_HOME`.

### Install and environment

- **Natural-language steps need one more command.** Stagehand, which carries
  them out, is no longer installed with PixelCheck. If you use any of these,
  run `pixelcheck install agent` once per machine, and once per CI job before
  the run:
  - scenario steps `act`, `extract` and `observe`, and autonomous scenarios;
  - the commands `pixelcheck explore` and `pixelcheck benchmark`;
  - the MCP tools `audit_url`, `explore_url` and `extract` with an API key,
    and `act` calls that contain an `act` step.

  Without it they stop with a message that names the command, before any
  browser opens. Everything else works without it: `see`, `judge`, `compare`,
  `diagnose`, `act` with fixed steps, audits an AI does itself, and
  scenarios made of the other steps.
- **The command does not touch your project.** It installs into
  `~/.pixelcheck/agent` (`$PIXELCHECK_HOME/agent` when that is set in your
  environment). If your project already lists `@browserbasehq/stagehand` in
  the range `~3.7.4`, that copy is used and there is nothing to do.
- **A project with another Stagehand version** can no longer install
  PixelCheck next to it: npm stops with `ERESOLVE`. Install PixelCheck
  globally, or in a folder of its own, and use `pixelcheck install agent`.
- **Code that imports `@browserbasehq/stagehand` and relied on PixelCheck to
  bring it** has to list it itself.
- **PixelCheck needs Playwright 1.66.1 or later** in the 1.x line. A project
  with an older one keeps it, and npm installs a second copy for PixelCheck.
  Browsers of the new version are downloaded at install time.
- **`AUDIT_HOME` is no longer read.** It was the name of `PIXELCHECK_HOME`
  before 1.0, and warned at every use since. If you still set it, set
  `PIXELCHECK_HOME` to the same folder. Otherwise PixelCheck uses
  `~/.pixelcheck/`, with a spend history and caches of its own, and says so
  once.

### Commands

- **`pixelcheck run`, `explore` and `benchmark` have the network guard on.**
  A page they open can no longer reach a private or local address that you
  did not name. Most setups need no change:
  - The addresses you wrote open as before, on your machine and your network
    too: `base_url`, `admin_url`, `start_url`, each step's `url`, a benchmark
    task's URLs and `--url`.
  - A page on your machine may use your other local servers.

  What is refused is another private address that a page or a redirect leads
  to, such as an internal API or image server your scenario does not
  mention. The run goes on without it, **exits with code 1**, and the
  terminal and the report name the address and the setting that opens it:
  `PIXELCHECK_ALLOW_HOSTS=10.0.0.5:8080`. `--no-guard` runs as 4.x did;
  `--guard` stops the run where the guard cannot be used. Cloud metadata
  addresses are never opened.

  These commands now use the proxy in `HTTPS_PROXY` and `HTTP_PROXY` when it
  is an `http://` or a `socks5://` one, and leave out what `NO_PROXY` names.
  Behind another kind of proxy they run without the guard and say so. So they
  do behind one in the network settings of macOS, Windows or GNOME, unless
  `PIXELCHECK_USE_SYSTEM_PROXY=1` lets the guard use it (macOS and Windows).
  `runAudit` in your own program is unchanged unless you pass `netGuard`.
- **`pixelcheck run` asks for a key only when a model has work to do.** A
  run whose scenarios have no `act`, `extract`, `observe`, `assert_visual` or
  `computer_use` step, and are not autonomous, needs no `ANTHROPIC_API_KEY`
  and does not ask for consent, since it sends no page to anybody.
- **`custom` steps do not run unless you allow them.** Add
  `--allow-custom-handlers` to `pixelcheck run` (in a program,
  `runAudit({ allowCustomHandlers: true })`) if your scenarios have such
  steps. Without it the file they name is not loaded and the step fails.
- **`pixelcheck run` exits with 0 when functional scenarios pass.** A run
  without any step that gives a score exited with 1 also when every step had
  passed. A job that expected 1 there sees 0 now.
- **`pixelcheck run` exits with 1 when planned units did not run**: when there
  was nothing to run, and also when the budget was spent before every unit
  had started, even if the units that ran passed. A job that relied on 0
  there has to raise `--budget` (or `budget_usd`), or choose fewer units with
  `--scenario` or `--persona`.
- **`pixelcheck init` without a folder exits with 1 when its input ends before
  the last question.** It wrote nothing before either, but exited with 0. In a
  script, give the folder: `pixelcheck init <dir> --name <name> --url <url>`.
- **`pixelcheck doctor` exits with 0 without an API key.** A missing key was a
  failure before. A script that used the exit code to look for the key has to
  look at the variable itself.
- **`pixelcheck run --tag caller` is refused.** The history uses that tag for
  audits an AI judged itself.

### Scenarios and personas

- **Some `act` steps that used to pass in a scenario no longer do.** When the
  main attempt failed, a click on `selector_hint` counted as the whole step,
  also for "Type hello into the name box". It is now used only for
  instructions that are a click. And after a timeout or a lost connection
  the step ends with `timeout_maybe_applied` and does not try the action
  again. See [When an `act` step
  fails](docs/writing-scenarios.md#when-an-act-step-fails).
- **A check that never checked anything no longer passes.** It either finds
  something now, or its file does not load and the error says what to write:

  | In 4.0.x this passed whatever the page showed | Now |
  |---|---|
  | `assert_dom` with a `selector` and no `expected` | Passes when the element is on the page. For an element that must be absent, write `expected: { count: 0 }`. |
  | A field that an `assert_…` or `check_email` step does not have, on the step or in its `expected`, such as `expect:` or `contains:` | Does not load. Use the field the error names. A note belongs in `description`. |
  | A `network`, `performance`, `error` or `interaction` criterion with no limit in `expected`, or with a misspelled one | Does not load. |
  | `success_criteria` in a scenario without `mode: autonomous` | Does not load. |

  Every other scenario loads as before. Where a dropped field changes what is
  tested, such as `expected` on an `act` step, the run prints a warning.
- **Three settings that did nothing in 4.0.x now work.** Look at them if your
  scenarios have them:
  - `exclude` in `assert_a11y`: what it names is no longer checked, so there
    can be fewer violations and a higher score.
  - `timeout` in `assert_dom`: the check waits up to that long, once, and
    `retry` is not used. Without it, nothing changes.
  - `dimensions` in `assert_visual`: the critic scores these in that step.
    Before, it scored the scenario's `scoring_dimensions` in every step. To
    keep that, remove `dimensions`.
- **Your `personas/` folder no longer hides the bundled personas.** If a
  scenario's `applies_to` names a bundled persona that your folder does not
  have, the scenario was skipped for it and now runs. Remove the id from
  `applies_to` if you do not want that.
- **`--personas` with a folder that is not there exits with 1.** Leave the
  option out if the project has no personas of its own.
- **Ids of personas and scenarios follow one rule.** An id holds 1 to 80
  letters, digits, `-`, `_` and `.`, and does not start with `.`. A file
  with another id does not load, and the error names the file. Change the
  id there, and in the `applies_to` lists of the scenarios that name it.
- **Scenarios and personas cannot read PixelCheck's own secrets.** A file
  that names `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ADMIN_COOKIE`,
  `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID`, in
  `${env.…}`, `test_credentials` or `proxy_env`, does not load. If the site
  under test needs the same value, set it under another name.

### Models and scores

- **New default models.** They are used only with an API key and only where you
  name no model. The `config.yaml` that `pixelcheck init` of 4.x wrote names
  three: take out its `models:` part to use the new ones. To keep all those of
  4.x, write them in `config.yaml`:

  ```yaml
  models:
    critic: claude-sonnet-4-6
    computer_use: claude-opus-4-6
    planner: claude-opus-4-6
    navigator: claude-sonnet-4-6
    replan: claude-sonnet-4-6
    navigator_economy: claude-haiku-4-5-20251001
  ```

  In an MCP call, pass `model: "claude-sonnet-4-6"` to `judge`, `compare` or
  `diagnose`; for `pixelcheck calibrate`, `--model`. Scores of two models are
  not the same scale: compare a page's score only with scores the same model
  gave, and record a calibration baseline again after the change. A
  conversation passed to the library's `chat` can no longer end with an
  `assistant` message, which the new models refuse.
- **`compare` counts criteria for its overall winner**, instead of taking the
  model's word: the side that won more of them wins. A criterion that a
  picture cannot show is listed under `not_scored` and leaves the total of
  `judge` alone. Totals can differ from those of 4.x.

### MCP tools

- **Without an API key, the tools that review a page no longer fail.** `judge`,
  `compare`, `diagnose`, `extract`, and `see` with a `goal` reply with
  `status: "awaiting_judgement"`, and `audit_url` and `explore_url` with
  `status: "awaiting_walkthrough"`: the AI that called does the judging and
  calls again. An AI agent is told what to do in the reply. A script has to
  handle these, or pass `judge_by: "model"` to get the error as before. With
  a key in the server's environment nothing changes;
  `PIXELCHECK_JUDGE_BY=caller` hands the judging to the AI there too.
- **Long MCP calls reply after 45 seconds, before they are done.**
  `audit_url`, `explore_url` and `diagnose` with an API key then reply with
  `status: "running"` and a `job_id`, and `job_status` has the result later.
  The replies tell an AI agent what to do. A script that calls these tools
  must do the same, or pass `wait: true` to get one reply at the end, as
  before.
- **MCP replies of `see` and `act` carry a summary of the page diagnostics.**
  `diagnostics.network`, `cookies`, `storage` and `performance` moved to the
  JSON file named by `diagnostics.file`; the reply keeps a line of counts,
  the first failed requests and any pop-ups. To keep the full object in the
  reply, pass `diagnostics: "full"` on the call, or set
  `PIXELCHECK_DIAGNOSTICS=full` in the MCP server's environment. The result
  contract is 3.0.0. The library and the command line are not affected.
- **MCP replies leave out fields that an AI does not use.** If a script of
  yours reads one of these, set `PIXELCHECK_REPLY=v4` in the MCP server's
  environment: replies then have all of them, and the full page diagnostics.
  The setting goes away in 6.0. The library, the command line and report
  files are not affected.
  - In every reply: `schema_version`. `list_capabilities` has
    `result_schema_version`.
  - In `see`, `act`, `extract`, `judge`, `compare` and `diagnose`:
    `artifacts_dir`, `loaded_at`, `started_at`, `finished_at`; `url_input`
    unless the page is at another address; `persona_id` unless the call
    named a persona; `sha256`, `bytes`, `width` and `height` of every
    screenshot; `dom.headings` unless `dom.summary` was cut before the last
    of them.
  - In `act`: `steps[].cost_usd` when the call cost nothing.
  - In `extract`: `schema_used`, `instruction_used`, `selector_used`.
  - In `judge`: `diagnostics.visual`, and `diagnostics` when nothing else is
    in it.
  - In `compare`: from `judge` in `side_a` and `side_b`, `schema_version`,
    `diagnostics.visual`, and `url_input`, `url_final`, `title`,
    `screenshot`, `page_problem`, `rubrics`, `criteria` and `model` where the
    side or the comparison says the same.
  - In `diagnose`: `findings_by_dimension`.
  - In `list_capabilities`: `default` of a variable that has none.
- **MCP replies are JSON without indentation.** Code that parses them needs
  no change.
- **Page summaries include what is in frames and open shadow roots**, so
  `dom.summary` has more lines on a page that uses them.
- **`report_json` and `report_html` can be missing from an `audit_url`
  reply.** When the disk is full, the reply has the result and its cost, and
  `warnings` names the file that could not be written. The call used to fail
  instead, and what it had cost was not said.
- **`timeout_ms: 0` no longer means "no limit".** The page tools keep
  `timeout_ms` between 100 ms and 10 minutes, an `act` `wait` step between 0
  and 60 seconds, and each side of the viewport between 200 and 4,000
  pixels. A number outside its range is replaced by the nearest accepted
  one, and the reply says so. For a longer pause, use several `wait` steps
  or wait for an element with `wait_for`.
- **A page opened as a `4g` or `3g` persona loads at that speed.** The
  persona's `network_profile` was ignored before. Pass
  `network_profile: "none"` on the call to load at full speed, or raise
  `timeout_ms` for a heavy page.
- **`diagnose` loads the page up to three times** and reports the load in the
  middle, since one load is chance. In a program, `loads: 1` keeps it to one.
- **`scenarios_dir` and `personas_dir` of the MCP tools stay in the
  project.** A folder elsewhere is refused unless `PIXELCHECK_SCENARIO_DIRS`
  names it in the MCP server's environment. `list_scenarios` and
  `list_personas` count the files that do not load instead of naming them.
- **`audit_url` has no `scenario` argument.** It was listed and never
  used: every call ran the built-in audit. A call that still passes it runs
  as before, and the reply says that the argument was ignored. To run a
  scenario file, use `pixelcheck run`.

### Your own programs

- **Type declarations of internal files are no longer in the package.** Those
  of the public entry are, with all they refer to. A program that imported
  types from a path such as `pixelcheck/dist/core/…` takes them from
  `pixelcheck` instead.

---

## v3.x → v4.0.0

4.0.0 changes what a tool call may reach and how page text appears in MCP
replies. Tool names, arguments and the result contract (2.1.0) are
unchanged. The command line and the library behave as in 3.x, except that
a page on this machine opens without a setting.

- **Pages on this machine open without a setting.** `localhost`,
  `127.0.0.1` and `[::1]` no longer need `PIXELCHECK_ALLOW_PRIVATE=1`.
  Other spellings (`0.0.0.0`, `[::]`, `app.localhost`) are refused; use one
  of the three with the same port, or name a `*.localhost` host with its
  port in `PIXELCHECK_ALLOW_HOSTS` (`app.localhost:3000`). A name such as
  `lvh.me` that leads to this machine opens over https only, with
  `name:port` in that list. `PIXELCHECK_BLOCK_LOOPBACK=1` refuses them all.
- **Inside an MCP tool call, what the page reaches is checked too.** A host
  name is judged by the addresses it resolves to, so a name that points at a
  private address (an internal preview domain, a Tailscale machine name) is
  refused where it used to open. Add it to `PIXELCHECK_ALLOW_HOSTS`
  (`host` or `host:port`) in the MCP server's environment. A redirect,
  iframe, image, `fetch` or WebSocket to a private or metadata address is
  refused, and the reply lists it. If the page itself is refused (its URL
  redirects to such an address), the call fails and names the refused
  origin.
- **A local app that sends the browser to a second local port** (an auth
  server on `:8080`) is refused there. Add that port to
  `PIXELCHECK_ALLOW_HOSTS`, such as `localhost:8080`. That lets navigations
  back to it. A plain-http port is not opened to requests from other
  sites; an https port takes any connection, since the guard cannot read
  inside the TLS tunnel. An entry for this machine without a port is
  ignored, and the reply names it.
- **Link-local addresses** (169.254.0.0/16, fe80::/10), where clouds run
  internal services, are no longer opened by `PIXELCHECK_ALLOW_PRIVATE=1`.
  Name the address itself in `PIXELCHECK_ALLOW_HOSTS` to open one.
- **Proxies.** Tool calls use `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` and
  `NO_PROXY` from the MCP server's environment, not the operating system's
  proxy settings or a PAC file. Only an `http://` proxy can be chained; with
  a `socks5://` or `https://` proxy, pages on this machine still open and
  other pages fail with an error that names the proxy. The proxy is asked
  for a tunnel to the address PixelCheck checked, not to the name; a proxy
  that must resolve internal names itself, or tunnels only to names or only
  to port 443, needs `PIXELCHECK_UPSTREAM_RESOLVES=1`.
- **Page text in MCP replies is fenced.** In the replies of `see`, `act`,
  `extract`, `judge`, `compare` and `diagnose`, the title, headings,
  summary, text excerpt, console messages and popup text are wrapped as
  `<<<UNTRUSTED:token from origin>>>…<<<END:token>>>`; from 4.0.1 so are
  console locations, cookie names, storage keys, the page's words quoted in
  an error, and what a model wrote about the page. Code that compares
  one of these strings exactly must strip the fence first; see
  [`docs/contracts/RESULT_SCHEMA.md`](docs/contracts/RESULT_SCHEMA.md#page-text-in-mcp-replies-is-fenced).

---

## v2.x → v3.0.0

- **MCP and CLI users:** no configuration changes. Tool names and arguments
  are unchanged.
- **Code that reads results:** result contract 2.0.0.
  `DiagnoseResult.overall_health_score` can be `null` when no score could be
  computed (treat it as unknown, not as 100), and `list_capabilities`
  entries may omit `description`, `input_schema`, `cacheable`,
  `cost_estimate_usd` and `side_effects`.
- **Code that imports the zod schemas from the package:** they are zod 4
  schemas now, so calls to zod 3-only APIs on them need updating.
- **Installing:** a new release is published under the `next` dist-tag
  first and reaches `latest` after it has been checked. To try one early,
  install `pixelcheck@next`.
- **Result cache:** entries written by 2.x are not reused, so the first
  calls after upgrading run uncached.

---

## v1.x → v2.0.0

- **Node 22 or later.** Node 20 is no longer supported (`engines.node` is
  `>=22.0.0`). Move to Node 22 or 24; `pixelcheck doctor` reports the
  version it needs.

---

## v0.3.x → v1.0.0

v1.0 is the first **commercially-supported** release. The public API
(CLI flags, config schema, Result Schema 1.2.0, MCP tool surface) is
now stable per our [Stability Commitment](README.md#stability-commitment).

This section lists every change a v0.3 user must read before upgrading.

### Required action: rename — `ai-browser-auditor` → `pixelcheck`

**Breaking — package name + CLI bin + MCP server bin all renamed.**

v1.0 ships under the new product name **PixelCheck**, aligning the
package, CLI, MCP server, and brand to the AI-first MCP infrastructure
positioning ([ADR-001](docs/decisions/ADR-001-AI-first-positioning.md) /
[ADR-002](docs/decisions/ADR-002-primitive-first-architecture.md) /
[ADR-033](docs/decisions/ADR-033-rename-to-pixelcheck.md)).

**What changed**:

| Concept | v0.3.x | v1.0.0 |
|---|---|---|
| npm package name | `ai-browser-auditor` | `pixelcheck` |
| CLI bin | `ai-audit` | `pixelcheck` |
| MCP server bin | `ai-audit-mcp` | `pixelcheck-mcp` |
| Default data home | `~/.ai-browser-auditor/` | `~/.pixelcheck/` |
| GitHub repo | `xcodethink/ai-browser-auditor` | `xcodethink/pixelcheck` (auto-redirect) |
| Brand H1 | "AI Browser Auditor" | "PixelCheck" |
| Tagline | "Your AI-powered product experience reviewer" | "MCP server giving AI agents real eyes and hands on the web" |

**Command-by-command mapping**:

```bash
# v0.3.x                                  v1.0.0
ai-audit init projects/my-app          → pixelcheck init projects/my-app
ai-audit run --project projects/my-app → pixelcheck run --project projects/my-app
ai-audit doctor                        → pixelcheck doctor
ai-audit history                       → pixelcheck history
ai-audit diff <a> <b>                  → pixelcheck diff <a> <b>
ai-audit trends --project my-app       → pixelcheck trends --project my-app
ai-audit benchmark --tasks <dir>       → pixelcheck benchmark --tasks <dir>
ai-audit calibrate                     → pixelcheck calibrate
ai-audit persona generate              → pixelcheck persona generate
ai-audit prune                         → pixelcheck prune
```

```jsonc
// ~/.mcp.json — v0.3.x
{
  "mcpServers": {
    "ai-browser-auditor": {
      "command": "node",
      "args": ["/abs/path/to/ai-browser-auditor/dist/mcp/server.js"],
      "env": { "ANTHROPIC_API_KEY": "sk-ant-..." }
    }
  }
}

// ~/.mcp.json — v1.0.0
{
  "mcpServers": {
    "pixelcheck": {
      "command": "pixelcheck-mcp",
      "env": { "ANTHROPIC_API_KEY": "sk-ant-..." }
    }
  }
}
```

**Migration steps**:

1. Uninstall the old package and install the new one:

   ```bash
   # global install
   npm uninstall -g ai-browser-auditor
   npm install -g pixelcheck

   # or per-project
   npm uninstall ai-browser-auditor
   npm install pixelcheck
   ```

2. Update your `~/.mcp.json` (and any equivalent in Cursor / Cline /
   Continue / Zed / Claude Desktop) to use the new server name + binary.

3. Update CI workflows:

   ```yaml
   # GitHub Actions
   - run: npm install pixelcheck && npx pixelcheck install
   - run: npx pixelcheck run --project .audit --min-score 7.0
   ```

4. Update any scripts, aliases, or documentation that reference
   `ai-audit` / `ai-browser-auditor`.

5. **Data directory migration**: on first run, v1.0 detects the
   legacy `~/.ai-browser-auditor/` directory and offers to migrate it
   to `~/.pixelcheck/`. Choose `[Y]es` to copy (originals are kept as
   `~/.ai-browser-auditor.v0.x.backup-<timestamp>/` for safety) or
   `[n]o` to start fresh. Override via env: `PIXELCHECK_HOME` (new
   primary) — also reads `AUDIT_HOME` (legacy alias) for one-version
   transition window.

6. **GitHub repo URL**: GitHub auto-redirects `xcodethink/ai-browser-auditor`
   → `xcodethink/pixelcheck`. Existing clone remotes keep working.
   Update them at your convenience:

   ```bash
   git remote set-url origin git@github.com:xcodethink/pixelcheck.git
   ```

7. **Schema `$id` URLs**: 30 published JSON Schemas now reference
   `github.com/xcodethink/pixelcheck/...`. Old URLs remain accessible
   via redirect for one minor version (v1.0.x); update downstream
   schema references at your convenience.

**Backward-compat shim** (one minor version, then removed in v1.1):

For users running v0.3 commands in pinned scripts, you can install
a thin alias for the transition window:

```bash
# In your shell rc:
alias ai-audit=pixelcheck
alias ai-audit-mcp=pixelcheck-mcp
```

This is **not** a supported v1.x API; it's a transition convenience.
Update your scripts to use `pixelcheck` directly.

**Why now**: v1.0 ship is the brand-defining moment. Aligning the
package name with the strategic positioning before npm publish avoids
irreversible name divergence and uses the 2026-Q2 MCP / vendor-agnostic
narrative window. See [ADR-033](docs/decisions/ADR-033-rename-to-pixelcheck.md)
for the full decision rationale.

### Required action: Node.js 16 → 18+

**Breaking — install fails on Node < 18.**

v1.0 requires Node.js 18.x or later. v0.3 ran on Node 16+.

```bash
# Check your Node version
node --version

# Upgrade via nvm (recommended)
nvm install --lts
nvm use --lts

# Or via fnm
fnm install --lts
```

**Why**: v1.0 native dependencies (better-sqlite3, sharp, playwright
1.x) ship prebuilt binaries for Node 18+ ABI; Node 16 builds were dropped
upstream.

If you cannot upgrade Node, stay on v0.3.x for the supported window
(see [SECURITY.md § Supported Versions](SECURITY.md#supported-versions)).

### Required action: review accessibility audit results

**Breaking — same site may report MORE WCAG violations after upgrade.**

v0.3's `assert_a11y` step passed `runOnly: ["wcag2aa"]` to axe-core.
Because axe's `runOnly` is **exact-match**, this silently missed all
Level A WCAG rules (image-alt, label, button-name, link-name, etc).

v1.0 fixes this via `expandAxeStandard()` ([ADR-030](docs/decisions/ADR-030-axe-standard-cumulative-expansion.md)):

| Standard input | v0.3 axe tags | v1.0 axe tags |
|---|---|---|
| `wcag2aa` | `["wcag2aa"]` | `["wcag2a", "wcag2aa"]` |
| `wcag22aa` | `["wcag22aa"]` | `["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"]` |

**What you'll see**: First v1.0 audit of the same site reports more A11y
issues. This is **NOT a regression** — those violations were always present;
v0.3 just didn't report them.

**What to do**:
1. Run `ai-audit run --tag pre-v1.0-baseline` on v0.3 (last time, using legacy CLI bin)
2. Upgrade to v1.0 (which renames the bin to `pixelcheck`)
3. Run `pixelcheck run --tag v1.0-baseline`
4. Compare with `pixelcheck diff pre-v1.0-baseline v1.0-baseline`
5. Triage the new findings — these are legitimate WCAG Level A violations

If you want the old (under-reporting) behaviour for a transition window,
explicitly pass `standard: wcag2aaa` (skips Level A) — but this is
**not recommended** for ADA / EAA / Section 508 compliance reporting.

### Required action: review screenshot dimensions

**No change** — v1.0 default viewport remains 1280×720 (matches PDF
output viewport since v0.3.5).

### Optional: update CI workflows

v1.0 ships first-party GitHub Actions workflows in `.github/workflows/`:

- `ci.yml` — 8-config matrix (4 OS × 2 Node: 20 / 22) running every PR
- `integration.yml` — Playwright e2e + file-lock-race on Ubuntu
- `coverage.yml` — coverage gate (ADR-017 ratchet; thresholds in vitest.config.ts)
- `sbom.yml` — CycloneDX SBOM on release tag

If your fork pre-v0.3 had its own `.github/workflows/`, you'll see no
conflict — our new workflow filenames don't collide. Cherry-pick or
adopt as you like.

### Optional: Anthropic SDK upgrade

v0.3 used `@anthropic-ai/sdk@0.39`; v1.0 uses `@anthropic-ai/sdk@^0.92`.
**No code change required** for users — v1.0 internally uses the new
SDK; your CLI / MCP / config interface is unchanged.

If you import `@anthropic-ai/sdk` directly in your downstream code (not
recommended — use `pixelcheck`'s wrappers), check the
[Anthropic SDK CHANGELOG](https://github.com/anthropics/anthropic-sdk-typescript/blob/main/CHANGELOG.md)
for any direct-API breaking changes.

### Optional: Stagehand stays on v2.5.8

v1.0 deliberately ships Stagehand v2.5.8 (not v3). v3's act/observe API
is a major surface change ([ADR-028](docs/decisions/ADR-028-stagehand-v3-deferred.md))
that we'll address in **v1.1**. For v1.0 users:

- **No code change** if you only use the high-level `pixelcheck` CLI / MCP server
- **No code change** if you use the library's `act` / `extract` primitives — we wrap Stagehand internally

If you import `@browserbasehq/stagehand` directly (rare — not recommended),
stay on v2.5.x in your tree as well.

### Optional: Zod stays on v3

Same pattern as Stagehand. v1.0 uses Zod v3.25.x ([ADR-027](docs/decisions/ADR-027-zod-3-lock-in.md)).
Zod v4 evaluation is deferred to v1.1. **No user action required**.

### URL changes

- The repository URL changed:
  - v0.2.x referenced `github.com/anthropics/ai-browser-auditor` (an erroneous v0.2 reference, fixed in v0.3)
  - v0.3 referenced `github.com/xcodethink/ai-browser-auditor`
  - **v1.0 references `github.com/xcodethink/pixelcheck`** (renamed; GitHub auto-redirects from the old URL)
- All 30 published JSON Schema `$id` URLs updated accordingly to the new repo.
- SARIF `tool.driver.informationUri` now points to the new repo.
- PR diff comment footer link now points to the new repo.

**What to do**: if you cached schema URLs in any downstream system
(internal registries, contract tests pinned to old URL), update to the
new prefix `https://github.com/xcodethink/pixelcheck/blob/main/docs/schemas/`.
Old URLs remain accessible via GitHub's automatic redirect for at least
one minor version cycle.

### Package metadata changes

`package.json` now declares `os: ["darwin", "linux", "win32"]` and
`cpu: ["x64", "arm64"]`. Platforms outside this list (e.g., Linux
mips64, Windows ARM32) will be **skipped** by npm at install time
(not error — by design). If you operate on such a platform and got
v0.3 to install via fallback, v1.0 will not.

Reach out via [GitHub Issues](https://github.com/xcodethink/pixelcheck/issues)
if your platform is not covered — we may consider extending support
in v1.1+.

### What did NOT change (no action required)

- **Result Schema** stays at version `1.2.0` — your stored audit.json
  files continue to parse correctly with v1.0
- **CLI flags / subcommands** — every v0.3 flag still works in v1.0
- **Config file shape** (config.yaml / scenarios/*.yaml / personas/*.yaml)
  — no schema breaks
- **MCP tool surface** — all 12 tools (`audit_url`, `see`, `act`, etc)
  unchanged
- **History database schema** — v1.0 includes a forward migration
  ([ADR-026](docs/decisions/ADR-026-unified-db-migrations.md));
  existing `history.db` files upgrade automatically on first open

---

## General upgrade tips

### Always tag your last pre-upgrade audit

```bash
# Before upgrading (using legacy v0.3 bin)
ai-audit run --tag last-v0.3
git tag pre-v1.0-baseline
git push origin pre-v1.0-baseline

# Upgrade (uninstall old, install new)
npm uninstall ai-browser-auditor
npm install pixelcheck@latest

# After upgrade (new bin name)
pixelcheck run --tag first-v1.0
pixelcheck diff last-v0.3 first-v1.0
```

This gives you a concrete diff to review with stakeholders so the
"why are there suddenly more issues?" conversation has data backing.

### Lock the version in CI

```json
// package.json — stay on a known-good major
"dependencies": {
  "pixelcheck": "^1.0.0"
}
```

`^1.0.0` will pull every v1.x patch + minor (safe per SemVer + our
[Stability Commitment](README.md#stability-commitment)) but never v2.0.

### Read the CHANGELOG before upgrading minors

Every minor / patch release documents user-visible changes in
[CHANGELOG.md](CHANGELOG.md) under `## [Unreleased]` or `## [vX.Y.Z]`.
We follow [Keep a Changelog](https://keepachangelog.com/) format.

---

**Last updated**: 2026-05-01
