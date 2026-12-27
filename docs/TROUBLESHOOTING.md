# Troubleshooting Guide

Runtime errors that hit you **after** install — i.e., the install
succeeded but something fails when you actually run `pixelcheck run` or
similar commands. For install errors, see
[docs/INSTALLATION.md § Common install errors](INSTALLATION.md#common-install-errors--fixes).

For configuration / philosophy questions, see [FAQ.md](../FAQ.md).
For security-sensitive disclosures, see [SECURITY.md](../SECURITY.md).

---

## First step: run `pixelcheck doctor`

Before reading further, run the bundled diagnostic:

```bash
pixelcheck doctor --verbose
```

It reports in two parts, each ending with `Ready.` or `Not ready`:

- **MCP page tools** (no API key needed): Node version, platform, proxy,
  data directory, disk space, the browser binaries, a real headless
  browser launch, and a handshake with the MCP server.
- **Audits and model calls**: API key, config, scenarios, personas, and
  whether the Anthropic API accepts the key (HTTP 401 means the key is
  wrong or revoked; 403 means it lacks permission).

Every failed or warned check comes with a remedy. Most issues below are
pre-detected by `doctor`. If you only use the MCP page tools, run
`pixelcheck doctor --for mcp`: it exits 0 when those are ready even
without a key.

The MCP `doctor` tool runs the same checks except the MCP handshake (the
server answering is already proven by the call). Its reply says
"Page tools ready: yes|no. Audits and model calls ready: yes|no." and is
flagged as an error only when the page tools are not ready.

---

## Table of contents

- [MCP client errors](#mcp-client-errors)
- [API + auth errors](#api--auth-errors)
- [Audit run errors](#audit-run-errors)
- [Browser + Playwright errors](#browser--playwright-errors)
- [Reports + output errors](#reports--output-errors)
- [CI integration errors](#ci-integration-errors)
- [Performance + cost issues](#performance--cost-issues)
- [Still stuck?](#still-stuck)

---

## MCP client errors

### The pixelcheck server does not show up in my client

Each client reads its own configuration; the README's
[Register with your client](../README.md#register-with-your-client) gives
the exact place for Claude Code, Cursor, Codex and Claude Desktop.

- **Claude Code:** `claude mcp list` shows the servers it found and whether
  each is connected. A `~/.mcp.json` file is not a user-wide setting: Claude
  Code reads `.mcp.json` only as a project file. Use
  `claude mcp add --scope user pixelcheck -- pixelcheck-mcp` instead.
- **Codex:** `codex mcp list`.
- **Claude Desktop:** quit it completely and start it again, then read
  `mcp-server-pixelcheck.log` in `~/Library/Logs/Claude` (Windows:
  `%APPDATA%\Claude\logs`).
- **Command not found:** install globally (`npm install -g pixelcheck`). A
  project-local install puts `pixelcheck-mcp` in `node_modules/.bin`, which
  the client does not search. If it is global and still not found, use the
  full path from `which pixelcheck-mcp` (Windows: `where pixelcheck-mcp`) as
  the command.

`pixelcheck doctor --for mcp` starts the installed server and lists its
tools. If that passes and the client still shows nothing, the problem is the
client's configuration or the PATH it gives the server.

### The first start times out (Codex)

Started through `npx -p pixelcheck pixelcheck-mcp`, the first start
downloads the package and its browser, which can take longer than Codex's
default `startup_timeout_sec` of 10 seconds. Install globally, or set
`startup_timeout_sec = 60` under `[mcp_servers.pixelcheck]` in
`~/.codex/config.toml`.

### `private network addresses are blocked by default`

Private addresses are refused unless the server's environment has
`PIXELCHECK_ALLOW_PRIVATE=1`, or `PIXELCHECK_ALLOW_HOSTS` naming the host
(`host` or `host:port`). Add it to the server's `env` in your client's
configuration, then restart the server (Claude Code: `/mcp`) so it takes
effect. An entry for a name allows it at any private address the name
resolves to, now or later, so name only hosts you control, not a name a
page sent the browser to. Cloud metadata endpoints stay blocked. A link-local address
(169.254.0.0/16), where clouds run internal services, opens only when
`PIXELCHECK_ALLOW_HOSTS` names the address itself, such as `169.254.10.5`;
`PIXELCHECK_ALLOW_PRIVATE=1` does not open it.

Pages on this machine open without a setting at `localhost`, `127.0.0.1` or
`[::1]`. A `*.localhost` name opens with its port in
`PIXELCHECK_ALLOW_HOSTS`, such as `app.localhost:3000`. Other spellings
(`0.0.0.0`, `[::]`) are refused, with `PIXELCHECK_ALLOW_PRIVATE=1` too: use
one of those with the same port. A
name such as `lvh.me`, or a `.test` name from `/etc/hosts`, that leads to
this machine opens over https only, with `name:port` in
`PIXELCHECK_ALLOW_HOSTS`; over plain http, use `localhost:3000` or
`app.localhost:3000` instead. For a local HTML file, serve its
folder with `python3 -m http.server 8000 --bind 127.0.0.1` and open
`http://127.0.0.1:8000/<file>`.

### The reply says the page tried to reach this machine

A local page may load from the machine's other local servers. When a
navigation comes back to this machine from another site (a sign-in callback,
for instance), it gets through only to the scheme and port of the page the
tool was asked to open. If your app sends the browser to a second local port,
add that port to `PIXELCHECK_ALLOW_HOSTS`, such as `localhost:8080`. An
entry for this machine without a port is ignored, and the reply names it.

When `PIXELCHECK_BLOCK_LOOPBACK=1` is set, the notice says so. No allow
setting lifts it; remove it from the server's environment and restart the
server to open this machine's pages again.

### The proxy "was not asked" or "answered 403 instead of connecting"

With `HTTPS_PROXY` / `HTTP_PROXY` set, the network guard looks each name up
on this machine, checks the address, and asks the proxy for a tunnel to that
address (`CONNECT 203.0.113.5:443`, and `:80` for plain `http`), not to the
name. Two kinds of proxy do not work with that:

- a proxy that resolves internal names this machine cannot (the reply says
  the proxy "was not asked, because this machine could not look the name
  up");
- a proxy that tunnels only to names, or only to port 443 (the reply says it
  "answered 403 instead of connecting", or another status).

For either, set `PIXELCHECK_UPSTREAM_RESOLVES=1` in the server's environment
and restart the server. The proxy then gets the name and looks it up itself,
so the guard no longer sees where the name leads: the proxy must refuse
private and local addresses itself.

### The proxy "is set to something that is not a proxy address"

A proxy variable (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, or their lower-case
forms) holds a value that is not an address: a port above 65535, two
addresses joined by a comma, a space inside the host. The network guard does
not skip it and go around the proxy, so pages that would need it fail and the
reply names the variable. Set it to one `http://` or `socks5://` proxy, such
as `http://proxy.example:8080`, or leave it empty, in the server's environment,
and restart the server. Pages on this machine and hosts in `NO_PROXY` still
open.

### A `socks5://` proxy "did not answer as a SOCKS5 proxy does" or "did not accept the user name and password"

The first means that something else listens at that address: many proxy
programs have one port for HTTP and one for SOCKS5. Write an HTTP proxy as
`http://host:port`. For the second, check the login in the proxy's address,
`socks5://user:password@host:port`; characters such as `@`, `:` and `/` in it
must be percent-encoded (`@` is `%40`). When the reply says that the proxy
"could not connect there", the proxy works and the site did not answer it.

### The proxy in the network settings "is chosen by a configuration script"

`PIXELCHECK_USE_SYSTEM_PROXY=1` is set, and macOS or Windows chooses its proxy
with a PAC file or by automatic discovery, which PixelCheck does not run. Ask
which proxy that is, and set `HTTPS_PROXY` and `HTTP_PROXY` to it in the
server's environment.

### A page "did not resolve to an address"

The page's name, or a name it redirected to, has no address that this
machine can look up. Check the spelling. If the name is only known inside a
network you reach through a proxy, see the proxy section above.

### A page "refused the connection" or "closed the connection"

The site did not answer: nothing was listening at that address and port,
it closed the connection, or it did not answer in time. For a development
server, check that it is running and on the port in the URL. Over MCP the
network guard connects to the site for the browser and says which of these
happened; the reply names the address the page went to when it was not the
URL you gave.

### `The browser is not installed`

Ask the agent to call the `doctor` tool with `fix: true`, or run
`npx pixelcheck install` in a terminal; on a new machine the terminal is
faster than a tool call. `headless: false` needs the full Chromium as well:
`npx pixelcheck install --headed`.

### `Firefox is not installed`, `WebKit is not installed`

A call asked for `browser: "firefox"` or `browser: "webkit"`. Run
`npx pixelcheck install firefox` (or `webkit`) in a terminal and call again;
the server need not be restarted. PixelCheck never downloads them by itself.
Without `browser` the page opens in Chromium.

### `WebKit opens only pages on localhost and on hosts in PIXELCHECK_ALLOW_HOSTS`

The network guard cannot cover WebKit fully, so WebKit opens only pages of
this machine and of hosts you name ([SECURITY.md](../SECURITY.md)). For a
site you trust, such as your staging server, add its host in the MCP server's
environment and restart it: `PIXELCHECK_ALLOW_HOSTS=staging.example.com`.
`PIXELCHECK_ALLOW_PRIVATE=1` does not change this. Leave out `browser` to
open the page in Chromium.

### `The browser could not start` or `The browser did not start within …`

The browser is installed but crashed, hung or could not be run, so no page
was opened. Ask the agent to call the `doctor` tool, or run
`npx pixelcheck doctor`: its `Browser launch` line shows Playwright's own
error. On Linux the usual cause is a missing system library;
`npx playwright install-deps chromium` (or `firefox`, `webkit`) adds them. An error such as
`spawn ENOEXEC` or `spawn Unknown system error -88` means the browser's
file is damaged, often by an install that stopped part-way:
`npx pixelcheck install`, or `doctor` with `fix: true`, installs it again.

### A tool says `ANTHROPIC_API_KEY` is missing

Only `calibrate_critic`, and the `act` and `note` steps of `act`, need
`ANTHROPIC_API_KEY`. `judge`, `compare`, `diagnose`, `extract`, `audit_url`
and `explore_url` ask for it only when the call says `judge_by: "model"` or
the server has `PIXELCHECK_JUDGE_BY=model`; leave that out and the AI that
calls them does the review or the audit. To use a key, set it in the server's environment, in the
client's configuration (the README shows where for each client). A key exported in your shell reaches the server only when the
client itself was started from that shell; a desktop app opened from the
Dock or the Start menu does not see it.

## API + auth errors

### `Missing required environment variables: ANTHROPIC_API_KEY`

Audits need an Anthropic API key for every step that calls Claude. v1.0 friendly catch
already prints the remedy:

```
[pixelcheck] ANTHROPIC_API_KEY not set.
  Get a key at https://console.anthropic.com → set ANTHROPIC_API_KEY=sk-ant-...
  Run `pixelcheck doctor` to verify your environment.
```

Set the key in your shell:

```bash
export ANTHROPIC_API_KEY=sk-ant-api03-...
pixelcheck run
```

For a project-local override, create `.env` (gitignored — see [.gitignore](../.gitignore)):

```
ANTHROPIC_API_KEY=sk-ant-api03-...
```

The command line loads it automatically; a variable already set in the
shell wins over the file. Two kinds of variable are not taken from a
project `.env`, so a repository checked out from someone else cannot use
them against you: `ANTHROPIC_BASE_URL`, unless the key in effect comes
from the same file, and `NODE_OPTIONS`, `LD_*`, `DYLD_*` and
`PLAYWRIGHT_BROWSERS_PATH`, which would make the browser load other code.
Set those in the shell.

### `401 Unauthorized` from Anthropic API

Your API key is set but rejected. Causes:

| Cause | Fix |
|---|---|
| Key is for a different Anthropic account / org | Verify at [console.anthropic.com → API Keys](https://console.anthropic.com/settings/keys) |
| Key was revoked | Generate a new key |
| Key is correct but billing issue | Check console for "payment failed" banner |
| Key is correct but a default model is not enabled on your tier | Name a model your key can use under `models:` in `config.yaml`, for example `critic: claude-haiku-5-5` |

### `429 Rate limit exceeded`

Hit your tier's RPM / TPM cap. Two paths:

1. **Reduce concurrency**: `pixelcheck run --concurrency 1`
2. **Use a model with a higher limit**: under `models:` in `config.yaml`, for example `critic: claude-haiku-5-5`

The auditor doesn't auto-retry on 429 (avoids billing surprises). Re-run after a few minutes.

### `request to api.anthropic.com failed, reason: self-signed certificate in certificate chain`

Corporate proxy is doing TLS interception. Add the corp CA to Node's trust store:

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/corp-ca.pem
pixelcheck run
```

See [docs/INSTALLATION.md § Corporate proxy](INSTALLATION.md#corporate-proxy--firewall-environments) for details.

---

## Audit run errors

### `Consent declined`

You answered "n" / "no" / empty at the first-run consent prompt. Either:

- Re-run and answer "y" if you accept that data goes to Anthropic
  Claude API (read [PRIVACY.md](../PRIVACY.md) first if unsure)
- Or use `AUDIT_AUTO_CONSENT=1` in non-interactive contexts (CI / MCP)
- Or stop using vision-based steps — pure deterministic audits (`assert_a11y` /
  `assert_visual_diff`) don't trigger the prompt

### `Project directory not found: <path>`

`--project <dir>` resolves config / scenarios / personas from a project
directory. The path must exist + contain `config.yaml` + `scenarios/`.
Run `pixelcheck doctor --projectDir <path>` to diagnose.

### `Scenario file failed validation: ...`

Your scenario YAML has a schema error. The error message points to the
specific field. Common ones:

| Error | Fix |
|---|---|
| `Invalid enum value. Expected '...', received '<bad>'` | Check the field's allowed values in `docs/writing-scenarios.md` |
| `Required` (e.g., `applies_to.personas`) | Field is mandatory — add it |
| `Expected number, received string` | Wrap numeric values without quotes (or remove quotes) |
| `Expected array, received string` | YAML `- foo` for arrays, not bare strings |

`pixelcheck run --dry-run` validates without executing — useful for
iterating scenario YAML quickly.

### `BudgetExceededError: run-usd $X.XX exceeds limit $Y.YY`

Cost guard ([ADR-008](decisions/ADR-008-cost-guard.md)) intentionally stopped further LLM calls. Already-completed
units are saved. To continue:

```bash
pixelcheck run --budget 10.0      # bump per-run budget cap
```

Or set env caps (`AUDIT_COST_MAX_RUN_USD` / `AUDIT_COST_MAX_DAILY_USD`).

The daily ledger is at `~/.pixelcheck/cost-ledger.json` — see
your spending: `cat ~/.pixelcheck/cost-ledger.json`.

### `axe-core not available after injection`

Playwright failed to inject axe-core into the page (CSP issue, page
already navigated away, etc). The `assert_a11y` step gracefully returns
with status `warn` instead of crashing the audit. To diagnose:

1. Check the per-step `output` field in `audit.json` for the underlying error
2. If site has strict CSP, see if `addScriptTag` is permitted; some sites need a
   different injection path (open an issue if you hit this)
3. Try `--headed` to watch what the browser does

---

## Browser + Playwright errors

### `Target page closed` mid-step

The page navigated away or was closed before the step completed. Causes:

- Site redirects after a delay (e.g., login → dashboard)
- A modal / popup intercepted focus and the test clicked outside
- Network failure broke navigation

The auditor's recorder catches these as `pageerror` events visible in
`<unitDir>/console.log`. Inspect that log + the `--trace` output (Playwright
trace viewer):

```bash
pixelcheck run --trace
npx playwright show-trace reports/<runId>/<unit>/trace.zip
```

### `Timeout 30000ms exceeded` waiting for an element

Page is slower than the step's timeout, or the selector is wrong:

```yaml
# Increase per-step timeout
- type: click
  selector: "[data-testid=submit]"
  timeout_ms: 60000
```

For semantic / NL steps that resolve to a selector at runtime (`act`),
the timeout governs the entire AI + click cycle.

### `The page did not answer within 10 s while …` or `Taking the screenshot timed out`

The page was busy running a script of its own that did not return, or it
was navigating to an address that never answered. A script PixelCheck sends
to such a page is not run, so each read of it (its title, the DOM summary,
the layout) stops after 10 s, a screenshot after 30 s, and the call ends
with this error instead of waiting until the client gives up. The settle
step after `load` treats a page that does not answer as not settled
(`may_still_be_loading: true`).

Retry once the page has finished loading. If it never does, look at the
page itself: a script in an endless loop, or a redirect to a server that
does not respond.

### Screenshots are all-white / all-black

Page took a screenshot before render finished. Two fixes:

```yaml
- type: visit
  url: https://example.com
  wait_until: networkidle    # default is 'load'; networkidle waits longer

- type: wait
  ms: 2000                   # explicit wait

- type: screenshot
```

Or use `assert_a11y` / `see` which include built-in stability gates ([ADR-009](decisions/ADR-009-concurrency-safety.md)).

### `Video was not recorded: ffmpeg is missing`

Playwright records video with its own ffmpeg build, which it keeps next to
the browsers (`ffmpeg-<revision>/` in the Playwright cache) and downloads
separately from them. Older installs fetched only the browser, and a cache
copied from another machine may lack that folder. The audit still runs,
without video, and says so in the report, the CLI output and the
`audit_url` reply. To add it:

```bash
npx pixelcheck install       # or: pixelcheck doctor --fix
```

`pixelcheck doctor` shows it as `ffmpeg (audit video)`. Earlier versions
failed the audit instead, with `Executable doesn't exist at
.../ffmpeg-<revision>/ffmpeg-...`; the same command fixes that.

`Video was not recorded: Playwright publishes no ffmpeg build for
<platform>/<arch>` means there is nothing to download for this machine
(for example Windows on Arm). Audits there run without video;
`pixelcheck install` cannot change that.

### `file-lock cross-process race` flake

A known flake in early versions. **Fixed in v1.0** via `vitest.integration.config.ts`
(forks pool). If you see this in v1.0 output, file an issue with the
full `--trace` output.

---

## Reports + output errors

### `Could not create the reports folder`

An audit writes its reports under the working directory: `./reports` for
the CLI (or the folder `--out` names), and `./reports/mcp` or
`./reports/mcp-explore` for `audit_url` and `explore_url`. When the process
cannot write there, the run stops before it starts, and the error names
the folder that is not writable. Run the CLI from a folder you can write
to, or pass `--out <dir>`. For the MCP server, set its working directory
(`cwd`) in your client's configuration to a folder you can write to, then
restart the server.

### `audit.pdf` is missing

PDF generation needs Chromium spawn — slower than HTML / JSON. Default
is ON; if you skipped it via `--no-pdf` and want it back:

```bash
pixelcheck run --pdf
```

If `--pdf` is set but PDF still missing, check:

1. Run logs for `[reporter-pdf] failed: ...`
2. Available disk space (PDFs are ~500KB each)
3. Whether Chromium spawned successfully (`pixelcheck doctor`)

### `audit.html` opens but is blank / broken

Likely a SPA-mode bug — open `audit-explorer.html` instead (interactive
report). If both are broken, check browser console for JS errors (open
`audit.html` in Chrome DevTools).

### History trends say "no runs found"

`pixelcheck trends` reads `reports/history.db`. The DB is created on first
audit; if you're running trends before any successful audit, you'll see
this message.

To verify:

```bash
ls reports/history.db
sqlite3 reports/history.db "SELECT COUNT(*) FROM audit_runs;"
```

### Schema regen produces uncommitted changes in CI

The CI gate (`npm run schemas` then `git diff --quiet docs/schemas/`)
fails if the published JSON schemas drift from your Zod source. Locally:

```bash
npm run schemas
git add docs/schemas/
git commit -m "schemas: regen after <change>"
```

---

## CI integration errors

### GitHub Code Scanning rejects our SARIF

Common SARIF upload errors:

| Error | Fix |
|---|---|
| `Schema validation: 'helpUri' must be valid URL` | Already fixed in v1.0 — pin to v1.0.0+ |
| `category` mismatch with prior upload | The upload action's `category` must match across runs; pin it explicitly |
| File too large | SARIF can grow with 1000+ issues; split via `assert_a11y` exclusions |

See [docs/integration/sarif-upload-verified.md](integration/sarif-upload-verified.md) for the full SOP.

### `audit.junit.xml` rejected by Jenkins / GitLab

JUnit format is permissive across consumers, but some require:

- A `<testsuite>` wrapper element (we emit one)
- Exit code 1 if any `<failure>` (we honor `--min-score`)
- Filename `*.junit.xml` (we use this; rename if your CI expects `TEST-*.xml`)

### Sticky PR comment gets duplicated on each run

`marocchino/sticky-pull-request-comment` requires a stable `header:`
field across runs. If you change the header, it posts a new comment.
Pin it:

```yaml
- uses: marocchino/sticky-pull-request-comment@v2
  with:
    header: pixelcheck-diff   # exact same string every run
    path: diff.md
```

### CI matrix runs out of disk space

Playwright's Chromium binary cache + node_modules can hit ubuntu-latest's
14 GB limit on heavy parallelism. Mitigations:

- `actions/setup-node` `cache: npm` (already used in our `ci.yml`)
- `concurrency: cancel-in-progress` to free aborted-run space
- Skip integration on PRs unless workflow files changed

---

## Performance + cost issues

### Audit runs take 10+ minutes for a small site

Possible causes:

| Cause | Fix |
|---|---|
| Many vision calls (every step has `screenshot` + `see`) | Reduce screenshot frequency; use `see` only on key pages |
| Computer Use loops without escape | Set `--budget 2.0` to force termination |
| Slow target site (3-5s per page load) | Pre-warm via `wait_until: load` instead of `networkidle` |
| Stagehand cold-start (~5s) | One per audit run; multi-step audits amortize this |

`pixelcheck run --observe --observe-port 9999` opens a live dashboard
showing per-step timing — useful for diagnosing where time goes.

### Daily costs higher than expected

Check the ledger:

```bash
cat ~/.pixelcheck/cost-ledger.json | jq
```

`days[<date>].usd` shows the actual daily total. If higher than expected:

1. Result cache might be disabled — verify `AUDIT_RESULT_CACHE_DISABLED` is unset
2. You're running `audit_url` / `explore_url` (high-cost) when `assert_a11y` would suffice
3. Computer Use steps loop more iterations than expected — set `max_iterations`

The cost-aware design is in [ADR-008](decisions/ADR-008-cost-guard.md) +
[ADR-015](decisions/ADR-015-result-cache.md).

### Memory peaks above 1 GB during audit

Chromium + Stagehand + multiple parallel units can spike. Mitigations:

- `--concurrency 1` runs units serially
- Skip 5-segment vision capture (currently no flag — open issue if you need this)
- Run on a larger CI runner (8 GB RAM standard for ubuntu-latest)

---

## Still stuck?

1. **Re-run with `--observe`** — opens a live dashboard at port 4000 (`--observe-port`) showing per-step state, screenshots, errors
2. **Check `pixelcheck doctor --verbose`** — second-look diagnostic
3. **Read the per-step `output` in audit.json** — every step records why it succeeded / failed
4. **Open a GitHub issue** with:
   - `pixelcheck doctor --verbose` output (redact your API key in the
     posted version — the verbose output already redacts it via
     [ADR-006](decisions/ADR-006-secrets-redaction.md))
   - Full error message + stack trace
   - Minimal scenario YAML to reproduce
   - `node --version`, `npm --version`, OS
5. **For security-sensitive issues**: don't open a public issue — see [SECURITY.md](../SECURITY.md)

---

**Last updated**: 2026-05-02
