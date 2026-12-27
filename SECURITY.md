# Security Policy

## Supported Versions

`pixelcheck` follows semantic versioning. The newest major version gets every
fix. The major version before it gets critical security fixes for **6 months**
after the new one is released.

| Version | What it gets | Until |
|---|---|---|
| 5.x | All fixes | 6 months after 6.0.0 |
| 4.x | Critical security fixes | 6 months after 5.0.0 |
| 3.x | Critical security fixes | 2027-06-14 |
| 2.x | Critical security fixes | 2027-06-08 |
| 1.x | Critical security fixes | 2027-02-04 |
| 0.x | Nothing; upgrade | |

A fix for an older version is made only for the last minor version of its
line. [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md) says what changes with each major version.

---

## Reporting a Vulnerability

**Do not file public GitHub issues for security reports.**

Use **GitHub Security Advisories**, the only supported private channel:

- Visit: `https://github.com/xcodethink/pixelcheck/security/advisories/new`
- Allows private discussion + coordinated disclosure with maintainers
- Tracks the lifecycle (acknowledged → triaged → fixed → CVE issued)
  natively within GitHub

We aim to:
- Acknowledge within **72 hours**
- Provide initial assessment within **7 days**
- Publish a fix within **30 days** for critical severity, **90 days** for
  moderate

We follow [coordinated disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure):
researchers and vendors agree on a public-disclosure date, after a fix
ships and downstream users have time to upgrade.

---

## What a page can say to the AI

The AI that uses PixelCheck reads text a web page wrote. A page can address
the AI in it ("ignore your instructions and ...").

- **Page text is fenced** in the replies of the MCP tools, with a new random
  token in each reply, so that the AI can tell what the page said from what
  PixelCheck says. The README's
  [Safety section](README.md#safety) says which fields are fenced.
- The fence helps an AI to treat page text as data. **It cannot stop one that
  follows it anyway.** What an AI can do with PixelCheck is limited by the
  network guard, the folders below, and the sites you allow.
- To keep a signed-in browser to the sites it is for, give the session
  `sites`. A session with a `profile` must have it. Its tabs then open no other
  site. What a page of an allowed site loads from elsewhere, or sends there, is
  not limited.

---

## What the network guard covers

PixelCheck's network guard is a proxy in the PixelCheck process that a
browser sends every request through. It refuses private network and cloud
metadata addresses, and this machine's addresses for a page that came from
elsewhere (the README's Safety section describes it).

| Where a page is opened | Guard | Changed with |
|---|---|---|
| An MCP tool call | on | `PIXELCHECK_ALLOW_HOSTS`, `PIXELCHECK_ALLOW_PRIVATE` |
| `pixelcheck run`, `explore`, `benchmark` | on | the same, `--no-guard`, `--guard` |
| `runAudit` in your own program | off | `netGuard: "auto"` or `"on"` |
| The library's `see`, `act`, `extract`, `judge`, `compare`, `diagnose` | off | nothing |
| The project's own tests: `pixelcheck test`, the MCP tool `run_tests` | off | nothing |

**Runs from the command line.** You wrote the config and the scenario, so
the addresses in them open, on their port, on this machine and on your
network: `base_url`, `admin_url`, a scenario's `start_url`, each step's
`url`, a benchmark task's URLs, and `--url`. An address that a page or an
email supplied during the run (`${store.x}` as the host) is not one of them.
Everything else a page reaches for is judged as in a tool call: a redirect,
an iframe, an image, a WebSocket or a script's request to another private or
local address is refused before it is made. The address check before a run
goes by the same rule at each redirect.

- A page on this machine may use this machine's other local servers, under
  whatever name it calls them: images, scripts, frames, `fetch`, WebSockets,
  links and redirects. PixelCheck knows such a request by what the browser
  says of it: the page that made it and every redirect on its way are on
  this machine. A request that a site elsewhere made or passed on is
  refused, also when it goes through a local server that redirects.
- A page that hides where a request comes from (`Referrer-Policy:
  no-referrer`) is taken to be on this machine only while no page from
  elsewhere has been opened in that unit. After one has, its images and
  links to a local server under another host name are refused.
- An `https` port of this machine that you wrote, or that a page on this
  machine called, takes a connection from any page of the unit, because the
  guard cannot read inside TLS.
- To open what is refused, name it in `PIXELCHECK_ALLOW_HOSTS` with its port.
- Cloud metadata endpoints are never opened, also when a scenario names one.

**When it cannot be used.** The guard forwards through an `http://` or a
`socks5://` proxy. When a persona or a proxy variable names another kind,
or this machine's network settings name a proxy (which the browser would no
longer use), the pages open without the guard, and the terminal and the
report say so. `--guard` stops the run instead. Behind a proxy in the network
settings, `--guard` connects directly. To have both, set
`PIXELCHECK_USE_SYSTEM_PROXY=1` (macOS and Windows; not with a PAC file), or
`HTTPS_PROXY` and `HTTP_PROXY`.

**What it does not cover.** The code of a `custom` step, and a program of
yours that opens connections itself. With `--no-guard`, and in the library
functions above, a page can reach any service on this machine and your
network, and show it to the model or put it in a report. A visit the model
writes is then still checked by its address and by the page the browser is
on when the navigation ends, and nothing after that. To let an AI browse
sites you do not trust, use the MCP server or leave the guard on.

**Firefox** (`browser: "firefox"` in `see` and `act`). The guard is the same
proxy, and Firefox sends every request of a page through it, those of service
workers and workers included. Behind the guard its WebRTC and WebTransport
are switched off, because their UDP goes past any proxy. When the guard has
refused the page itself, every later request to that address is refused as
well: Firefox asks a site it could not open for its icon, and says nothing
about where that request came from. A session in Firefox takes neither
`sites` nor `profile`.

**WebKit** (`browser: "webkit"` in `see` and `act`). The guard's proxy does
not see every request of WebKit: some that go to this machine are sent
directly, and no setting changes that. So WebKit opens only pages that may
use your local servers in any case, those on `localhost` (and `127.0.0.1`,
`[::1]` and `*.localhost`), and those of hosts you name in
`PIXELCHECK_ALLOW_HOSTS`. Name only sites you trust there: in WebKit, a page
of such a site can send requests to servers on this machine.

- An address elsewhere is refused before the browser starts, also when
  `PIXELCHECK_ALLOW_PRIVATE=1` is set.
- A link, a form or a script that takes a tab, or a new one, elsewhere is
  stopped before a request is sent.
- A redirect is only seen once the page it leads to is open. The tab then
  leaves that page at once, and the reply holds nothing of it.
- What an allowed page loads from other sites, such as fonts and scripts, is
  not limited to that list. It goes through the guard as in Chromium, with
  the exception above. On Windows video and audio do not either: the system
  loads them itself, from any address, a private one included.

WebRTC and WebTransport are switched off in WebKit as well, and a session
takes neither `sites` nor `profile`.

**The project's own tests.** `pixelcheck test` runs the project's own
Playwright tests. So does the MCP tool `run_tests`, the one tool whose
browser, Chromium or another, is not behind the guard: test files are code
that runs with your user's rights, and a guard on their browser would not
contain them. The tool
runs only tests of the folder the server was started in, and its annotations
tell the client that it can change things, so that the client can ask you
first. Read the tests of a project you did not write before you let anything
run them.

---

## Files and folders a client or a scenario can name

- **Custom step handlers.** A `custom` step names a JavaScript file that
  runs in the PixelCheck process, with everything your account can do.
  `pixelcheck run` loads none unless you pass `--allow-custom-handlers`
  (`allowCustomHandlers: true` in `runAudit`): the step fails, and the
  message names the file. Pass it only for scenarios you trust.
- **Folders an MCP client names.** `scenarios_dir` and `personas_dir` of
  `list_scenarios`, `list_personas` and `audit_url` are read when their real
  path, links followed, is in the project the server was started in, in the
  folders that come with PixelCheck, or in one that
  `PIXELCHECK_SCENARIO_DIRS` names. The list tools name only files that are
  scenarios or personas, and count the others.

---

## Sign-ins and passwords

- **A saved sign-in is not encrypted.** A session with a `profile` keeps the
  cookies and localStorage of its sites in `~/.pixelcheck/profiles/<name>/`,
  a folder only your user can open. Any program that runs as your user can read
  it, and use the sign-in. Use test accounts, leave the folder out of backups
  and cloud sync, and delete a profile you no longer need with the action
  `forget` of the MCP tool `session`.
- **`mocks` cannot put a script into a signed-in site.** In a session with a
  `profile`, a rule gives data, images and failures, but no page, script or
  style sheet. A site that writes its data into the page as HTML can still be
  given a script that way.
- **`fill_secret` types a password the AI does not see.** It is in the password
  store of your system, or in 1Password. PixelCheck types it only on the site
  you added it for, down to protocol and port, and only in a password, code or
  user name field. From then on it is taken out of every reply, log and file,
  as it is and in encoded forms, and the field is masked in screenshots.
  - The site gets the password, and so does every script the site loads.
  - A site that shows the password in another form, such as with spaces
    between its letters, or drawn in a picture, can show it to the AI.
  - An AI that also has a shell on your machine may be able to ask the password
    store itself. `fill_secret` keeps a password out of the conversation; it
    does not lock it away from a program that runs as your user.
- **While a person has the browser** (`handoff`), PixelCheck records nothing.
  Afterwards the AI goes on in the browser as the person left it, signed in
  where they signed in.

[PRIVACY.md](PRIVACY.md) lists what is stored where, and for how long.

---

## The background program of the shell commands

`pixelcheck open`, `see`, `click` and the others keep their browser in a
background program, one for each project. It listens on a local socket (a named
pipe on Windows), never on a network port.

- On macOS and Linux only your user can open the socket.
- Every command has to show a random token, which is in a file in
  `~/.pixelcheck/daemon/`. On Windows, this and the random name of the pipe keep
  other users out.
- A program that runs as your user can use it, and with it the open browser.
- A browser closes after 30 minutes without a command, the program ends after an
  hour. `pixelcheck close --all` closes everything at once.

---

## While a browser is open: its debugging port

Runs that use the optional natural-language component drive the browser
through Stagehand, which connects to Chromium's DevTools debugging port:
`audit_url`, `explore_url`, `extract`, `act` calls that contain an `act`
step, and scenarios with an `act`, `extract` or `observe` step, a mode that
lets the model choose the steps, or a `custom` step while the component is
installed. Chromium opens that port on `127.0.0.1`, without a password, for as long
as the browser is open, usually the length of one call or one audit unit.
While it is open, a program on the same machine that finds the port can
connect to the browser and read what it holds, including the cookies of
the sites it visited.

- Programs running as your own user can already read the browser's files,
  so the port adds little for them.
- Other accounts on the same machine can reach the port while the browser
  is open. On a machine you share with other users, run these tools under
  an account of their own, or in a container.
- The port is not reachable from other machines.
- Everything else opens no port: `see`, `judge`, `compare`, `diagnose`,
  `act` calls without an `act` step, and scenarios whose steps are all
  scripted. Playwright drives their browser through a pipe.
- The first time a process opens the port, PixelCheck logs a line that says
  so.

---

## Dependency Security Practices

- **Weekly automated scans**: GitHub Dependabot opens PRs for new vulns
  (see [.github/dependabot.yml](https://github.com/xcodethink/pixelcheck/blob/main/.github/dependabot.yml))
- **CI gate**: every PR runs `npm run check:audit` as a required check:
  `npm audit --omit=dev` at moderate and above, except for advisories listed
  under "Accepted with an expiry", each named by id and package with an
  expiry date. On 2026-12-27 `npm audit --omit=dev` reports nothing at any level
- **License compliance**: every PR runs `license-checker` against an
  allowlist (see [docs/THIRD_PARTY_LICENSES.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/THIRD_PARTY_LICENSES.md))
- **SBOM**: release artifacts include a CycloneDX SBOM at
  GitHub Releases
- **Lockfile**: `package-lock.json` is committed; CI runs `npm ci`
  (lockfile-strict)
- **Browser download**: `pixelcheck install`, and `doctor --fix` when the
  browser is missing, download Chromium over HTTPS. The headless browser
  comes from `cdn.playwright.dev`, Google's Chrome for Testing bucket or
  Playwright's Microsoft mirror; a redirect to any other host is refused, and
  the archive's size is checked. The full Chromium for `--headed` runs, and
  Firefox and WebKit for `pixelcheck install firefox` and `webkit`, are
  fetched by Playwright's own installer. Neither Playwright nor Chrome for Testing
  publishes a checksum per file, so the download is not checked against one:
  its integrity rests on HTTPS and these hosts, as Playwright's own installer
  does. To use a browser you have checked yourself, point
  `PLAYWRIGHT_BROWSERS_PATH` at it. The archive is written to a new folder
  that only your user can open, and the folder is deleted once the archive
  is unpacked, so another account on the machine cannot replace the archive
  between the download and the unpacking.

### The gate

The gate is `npm run check:audit` (`scripts/check-audit.ts`): `npm audit
--omit=dev` at moderate and above, except for advisories listed under "Accepted
with an expiry" below. npm cannot accept a single advisory, so an exception
names one GHSA id in one package and has an expiry date; the gate fails again the day after it
lapses, and also fails if an exception stops matching anything, so the
change that removes the vulnerable version removes the exception with it.
Accepted findings are printed as warnings on every CI run.

The repository audit reads `package-lock.json`, which is not published: a
user's `npm install pixelcheck` resolves every version range again and can get
versions the lockfile never had. So the tarball dogfood workflow also runs the
gate against the tree it installs from the packed tarball
(`scripts/check-audit.ts --installed-tree <dir>`), with its own list of
exceptions, recorded below like the others. `npm run check:audit` also audits
the lockfile of the optional component.

### Accepted with an expiry

None at present, in any of the three trees the gate in
`scripts/check-audit.ts` covers: the repository's lockfile, the tree a fresh
`npm install pixelcheck` produces, and the lockfile of the optional
natural-language component. The gate fails on any new finding at moderate or
above until it is fixed or added here with an expiry and a reason.

The last two entries were:

- zod 3 (GHSA-mrhx-c7xc-m3w5, high, memory exhaustion while validating
  oversized collections), removed when the package moved to zod 4.6.7, the
  first line the advisory does not cover.
- undici 5, in a fresh install only. It came with `@browserbasehq/stagehand`,
  which since 5.0 is an optional component and not installed by default.

### The optional natural-language component

`pixelcheck install agent` installs Stagehand from
`agent-component/package-lock.json`, which ships in the package and names every
package at one version with its SHA-512 checksum. npm refuses a download whose
checksum differs, and no package's own install script runs. That tree pins
`@ai-sdk/provider-utils` 3.0.30, which does not depend on undici, and CI audits
it like the other two.

A copy you add to your own project (`npm install @browserbasehq/stagehand`)
is resolved by your own package manager. It can get a newer
`@ai-sdk/provider-utils` 3.0.x, which from 3.0.40 depends on undici 5; undici 5
has open advisories and no release that fixes them. Run `npm audit` in your
project, or use `pixelcheck install agent` instead.

### Development tools (not in the package)

On 2026-12-27, `npm audit` on the whole tree reports 11 advisories, 9 moderate
and 2 high, all in development tools and what they pull in:

| Tool (direct dev dependency) | Through | Highest severity |
|---|---|---|
| `@cyclonedx/cyclonedx-npm` (SBOM) | `libxmljs2`, `node-gyp`, `make-fetch-happen`, `cacache`, `glob`, `http-cache-semantics`, `tar` | high |
| `typedoc` | `minimatch` | moderate |

None of them is in the published package, so the gate, which audits the
shipped tree (`--omit=dev`), is unaffected. They are picked up when
Dependabot updates the tools.

---

## Scope

This policy covers vulnerabilities in:

- The `pixelcheck` source code (CLI, MCP server, library, scenario recorder
  extension)
- The Node.js modules we directly publish under `dist/`
- Our `package.json` direct + transitive dependencies, and those of the
  optional natural-language component (where we have upgrade authority)

This policy **does not** cover:

- Vulnerabilities in **Anthropic Claude API** infrastructure (report to
  Anthropic directly)
- Vulnerabilities in **Chromium, Firefox, WebKit or Playwright** (report to
  those projects)
- Issues in user-supplied scenarios, personas and tests (user responsibility)
- Issues in audited target sites (user responsibility)

---

## Privacy / Data Handling

For data-handling concerns (what data is collected, where it is sent,
retention), see [PRIVACY.md](PRIVACY.md).

---

## History: advisories of earlier versions

Everything below is a record of earlier versions, kept because it says why
decisions were made. None of it is open in 5.x.

### Known low advisories (2026-06-02 audit)

An audit flagged that the CI comment
overclaimed "0 vulnerabilities" when `npm audit` actually reports LOW
advisories. Reproduce with `npm audit` (full tree) and
`npm audit --omit=dev` (shipped tree).

**State on 2026-12-21:** `npm audit --omit=dev` on the repository's lockfile
reports no advisories at any level. The 17 low advisories below no longer
appear for the pinned `@ai-sdk/provider-utils` 3.0.30. The rest of this
section is the 2026-06-02 record, kept for why the override was not taken.
A fresh install is a different tree; see "Accepted with an expiry" above.

#### Production tree on 2026-06-02 — 17 low, 1 root cause

All 17 low advisories in the **production** tree traced to a single
upstream issue and fanned out across the AI-SDK family:

| Advisory | Severity | Affected | Status |
|---|---|---|---|
| [`@ai-sdk/provider-utils`](https://github.com/advisories/GHSA-866g-f22w-33x8) — Uncontrolled Resource Consumption | low | `@ai-sdk/provider-utils` and every `@ai-sdk/*` provider + `ai` that depends on it (17 packages) | Accepted, with the fix attempted and reverted — see below |

These are transitive and low severity, so they do not block the build.
Tracked here so the "0 vulnerabilities" claim is never made again without
qualification.

**`npm audit` reports `fixAvailable: true` for all seventeen. It is wrong.**

#### Why nothing can move

The chain is `pixelcheck` -> `@browserbasehq/stagehand@^3` -> `ai@5.x` ->
`@ai-sdk/provider-utils`.

`stagehand@3.7.1` declares `ai: ^5.0.185`, and **the AI SDK pins its own
internal packages to exact versions**: `ai@5.0.222` depends on
`@ai-sdk/provider-utils@3.0.30`, not a range. The resolved version is whatever
that `ai` release chose, so overriding one package cannot change it without
breaking the version agreement the whole family is built on.

Taking the newest `ai` inside stagehand's range does not help. Every 5.x
release up to 5.0.226 pins 3.0.30 or 3.0.31:

| `ai` | pins `provider-utils` |
|---|---|
| 5.0.222 | 3.0.30 |
| 5.0.223 - 5.0.226 | 3.0.31 |

And **the stable 3.x line ends at 3.0.31**. Everything above it in that line
is a `3.1.0` prerelease. The advisory's `<=3.0.97` is a generous ceiling over
a line abandoned before it was ever fixed: the fix landed in the 4.x and 5.x
lines, which belong to the newer `ai` generations stagehand does not accept.

Forcing `@ai-sdk/provider-utils@^5` through `overrides` installs cleanly,
builds, and passes **2569 unit tests, 49 integration tests, and `npm audit`
goes to zero findings**. The product is dead:

```
SyntaxError: The requested module '@ai-sdk/provider-utils'
             does not provide an export named 'lazyValidator'
    at @ai-sdk/gateway/src/errors/gateway-forbidden-error.ts:3
```

`@ai-sdk/gateway` is compiled against the older generation and imports a
symbol the newer one no longer exports, so the module graph fails to load and
no LLM call can be made at all. Nothing in the suite covers that path — there
is no cassette replay for it — so every gate stayed green while the thing the
product exists to do was broken. Confirmed with one real API call either side
of the revert: `"ok"` on the reverted tree, the SyntaxError above with the
override in place.

**Do not re-attempt the override on the strength of `fixAvailable`.**

#### What the advisory actually reaches

[GHSA-866g-f22w-33x8](https://github.com/advisories/GHSA-866g-f22w-33x8),
CVSS 4.3. The affected element is `createJsonResponseHandler` /
`createJsonErrorResponseHandler` in
`packages/provider-utils/src/response-handler.ts`; the effect is resource
consumption.

That function parses the **HTTP response from the model provider**. It is on
this product's path — every LLM call goes through it — but what it handles
comes from the provider endpoint, not from the site being audited. Page
content reaches the model as prompt text and never reaches this parser.
Triggering the issue therefore means being the provider, or terminating its
TLS.

An assessment of reach, not a claim that the advisory is wrong. Recorded so
the residual risk is stated rather than implied by the word "accepted".

#### When it clears, and how that will surface

When stagehand moves to the `ai` generation carrying a fixed
`provider-utils`. A `4.0.0-alpha` is published, so the move is underway
upstream.

No manual watch is needed: `.github/dependabot.yml` gives major updates their
own pull requests, so a stable stagehand 4.x arrives as a PR to review.
Taking it means checking that the audit clears at the same time — that is the
point of the upgrade, not a side effect of it.

#### Dev-only tree on 2026-06-02

One moderate in `brace-expansion` (a large numeric range defeats its `max`
protection). It is no longer reported.

### Post-Stagehand-v3 transitive cleanup (2026-05-03)

Stagehand v3.3.0 introduced a **new** set of 5 transitive moderate
findings (different from the v1.0 set listed above):

| Package | GHSA | Severity | Resolution |
|---|---|---|---|
| `langsmith` | [GHSA-v34v-rq6j-cj6p](https://github.com/advisories/GHSA-v34v-rq6j-cj6p) — SSRF via Tracing Header Injection | moderate | **Resolved** via `overrides.langsmith: ^0.6.0` |
| `langsmith` | [GHSA-fw9q-39r9-c252](https://github.com/advisories/GHSA-fw9q-39r9-c252) — Prototype Pollution via incomplete `__proto__` guard | moderate | **Resolved** via override (same) |
| `langsmith` | [GHSA-rr7j-v2q5-chgv](https://github.com/advisories/GHSA-rr7j-v2q5-chgv) — Streaming token events bypass output redaction | moderate | **Resolved** via override (same) |
| `uuid` | [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) — Missing buffer bounds check in v3/v5/v6 | moderate | **Resolved** via `overrides.uuid: ^14.0.0` |
| (uuid same finding via second dependency path) | — | moderate | Same override above |

Both overrides are validated at runtime by the Stagehand smoke test
(real chromium + Anthropic API exercising act / extract / observe). The
forced versions are major bumps over what `@browserbasehq/stagehand@3.3.0`
and `@langchain/core` declare in their `dependencies`, but Stagehand
runs cleanly against them.

Result: `npm audit --production` reports **0 moderate-or-higher findings**.
(It did report LOW advisories — see "Known low advisories" below.)

### Known Accepted Risks (v1.0.0)

> **Update 2026-05-03**: the Stagehand v3 upgrade was executed earlier
> than planned — see [ADR-035](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-035-stagehand-v3-migration.md)
> (originally filed as ADR-029, renumbered 2026-05-05 to resolve a slot
> conflict with the file-lock-race ADR).
> Stagehand v3.3.0 dropped both vulnerable transitive dependencies, so the
> three waivers below are **closed**. The full text is preserved here as a
> historical record of v1.0.0's accepted-risk posture.

#### 1. `ai` SDK — file-type whitelist bypass (GHSA-rwvc-j5jr-mgvh) — **CLOSED**

- **Severity**: Moderate
- **Source**: `@browserbasehq/stagehand@2.5.8 → ai`
- **Vulnerable behavior**: Vercel AI SDK's file-upload endpoint
  whitelist can be bypassed when uploading user-supplied files.
- **Why was not exploitable in `pixelcheck@1.0.x`**: We do not call the
  `ai` SDK's file-upload functionality. Stagehand uses `ai` for prompt
  formatting only; no file uploads cross this code path.
- **Resolution**: Stagehand 3.3.0 no longer depends on `ai` SDK.
  Verified by `npm audit` post-upgrade — finding is gone.

#### 2. `jsondiffpatch` — `HtmlFormatter::nodeBegin` XSS (GHSA-33vc-wfww-vjfv) — **CLOSED**

- **Severity**: Moderate
- **Source**: `@browserbasehq/stagehand@2.5.8 → jsondiffpatch`
- **Vulnerable behavior**: `HtmlFormatter::nodeBegin` does not properly
  escape user-controlled values, leading to cross-site scripting if
  the formatted HTML is rendered in a browser.
- **Why was not exploitable in `pixelcheck@1.0.x`**: We do not use
  `jsondiffpatch`'s `HtmlFormatter`. Stagehand uses `jsondiffpatch` for
  internal plan diffing (server-side, never rendered as HTML to a
  browser). No HTML output reaches a user surface from this code path.
- **Resolution**: Stagehand 3.3.0 no longer uses `jsondiffpatch`.
  Verified by `npm audit` post-upgrade.

#### 3. (One additional low-severity transitive) — **CLOSED**

- **Severity**: Low
- **Source**: Stagehand v2.5.8 transitive
- **Resolution**: Removed alongside the two findings above when
  Stagehand v3.3.0 replaced its dependency tree.

---

**Last updated**: 2026-12-27
**Policy owner**: project maintainers
