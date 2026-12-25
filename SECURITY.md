# Security Policy

## Supported Versions

`pixelcheck` follows semantic versioning. We provide security
patches according to the schedule below.

| Version | Status | Patches until |
|---|---|---|
| 1.x | ✅ Active | 6 months after 2.0 ships (not yet scheduled) |
| 0.x | ⚠ Pre-release | No patches; upgrade to 1.x |

After a major version (e.g., 2.0) ships, the previous major (1.x) receives
critical security patches for **6 months**, then enters end-of-life.

---

## Reporting a Vulnerability

**Do not file public GitHub issues for security reports.**

Use **GitHub Security Advisories** (the only supported private channel for
v1.0):

- Visit: `https://github.com/xcodethink/pixelcheck/security/advisories/new`
- Allows private discussion + coordinated disclosure with maintainers
- Tracks the lifecycle (acknowledged → triaged → fixed → CVE issued)
  natively within GitHub

A dedicated email channel may be added in v1.x for users who can't access
GitHub Security Advisories (regulated networks, etc). Until then, please
use GHSA above.

We aim to:
- Acknowledge within **72 hours**
- Provide initial assessment within **7 days**
- Publish a fix within **30 days** for critical severity, **90 days** for
  moderate

We follow [coordinated disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure):
researchers and vendors agree on a public-disclosure date, after a fix
ships and downstream users have time to upgrade.

---

## Known Accepted Risks (v1.0.0)

> **Update 2026-05-03**: the Stagehand v3 upgrade was executed earlier
> than planned — see [ADR-035](docs/decisions/ADR-035-stagehand-v3-migration.md)
> (originally filed as ADR-029, renumbered 2026-05-05 to resolve a slot
> conflict with the file-lock-race ADR).
> Stagehand v3.3.0 dropped both vulnerable transitive dependencies, so the
> three waivers below are **closed**. The full text is preserved here as a
> historical record of v1.0.0's accepted-risk posture.

### 1. `ai` SDK — file-type whitelist bypass (GHSA-rwvc-j5jr-mgvh) — **CLOSED**

- **Severity**: Moderate
- **Source**: `@browserbasehq/stagehand@2.5.8 → ai`
- **Vulnerable behavior**: Vercel AI SDK's file-upload endpoint
  whitelist can be bypassed when uploading user-supplied files.
- **Why was not exploitable in `pixelcheck@1.0.x`**: We do not call the
  `ai` SDK's file-upload functionality. Stagehand uses `ai` for prompt
  formatting only; no file uploads cross this code path.
- **Resolution**: Stagehand 3.3.0 no longer depends on `ai` SDK.
  Verified by `npm audit` post-upgrade — finding is gone.

### 2. `jsondiffpatch` — `HtmlFormatter::nodeBegin` XSS (GHSA-33vc-wfww-vjfv) — **CLOSED**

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

### 3. (One additional low-severity transitive) — **CLOSED**

- **Severity**: Low
- **Source**: Stagehand v2.5.8 transitive
- **Resolution**: Removed alongside the two findings above when
  Stagehand v3.3.0 replaced its dependency tree.

## Post-Stagehand-v3 transitive cleanup (2026-05-03)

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
(It does report LOW advisories — see "Known low advisories" below.)

### CI policy

After ADR-035 + the post-v3 override cleanup above, CI gated on
`npm audit --production --audit-level=moderate` (tightened from the
v1.0 `--audit-level=high` gate). Low advisories are surfaced but below
this gate (documented below).

Since 2.1.1 the same check runs through `npm run check:audit`
(`scripts/check-audit.ts`): `npm audit --omit=dev` at moderate and above,
except for advisories listed under "Accepted with an expiry" below. npm
cannot accept a single advisory, so one finding with no fix reachable from
a release used to block every pull request. An exception names one GHSA id
in one package and has an expiry date; the gate fails again the day after it
lapses, and also fails if an exception stops matching anything, so the
change that removes the vulnerable version removes the exception with it.
Accepted findings are printed as warnings on every CI run.

The repository audit reads `package-lock.json`, which is not published: a
user's `npm install pixelcheck` resolves every version range again and can get
versions the lockfile never had. So the tarball dogfood workflow also runs the
gate against the tree it installs from the packed tarball
(`scripts/check-audit.ts --installed-tree <dir>`), with its own list of
exceptions, recorded below like the others.

When `@browserbasehq/stagehand` ships a new minor / patch that bumps
its own internal langsmith / uuid pins, the `overrides` block can be
removed in a follow-up PR (the override is harmless to keep but
unnecessary once upstream catches up).

---

## Accepted with an expiry

In the repository's lockfile, none at present. The last entry there, zod 3
(GHSA-mrhx-c7xc-m3w5, high, memory exhaustion while validating oversized
collections), was removed when the package moved to zod 4.6.7, the first line
the advisory does not cover. In the tree a fresh install produces, one chain is
accepted, below. The gate in `scripts/check-audit.ts` fails on any new finding
at moderate or above, in either tree, until it is fixed or added here with an
expiry and a reason.

### undici 5 in a fresh install — 15 advisories (6 high) — accepted until 2027-03-07

These are not in the repository's lockfile, which pins `@ai-sdk/provider-utils`
3.0.30. A fresh `npm install pixelcheck` resolves it to the newest 3.0.x, and
from 3.0.40 that release depends on `undici@^5.29.0`. undici 5 has no release
with these fixes (they are in 6.x), so nothing a pixelcheck release can choose
removes them while it depends on `@browserbasehq/stagehand` 3.x. Every published
release up to 2.2.0 installs the same tree.

| Advisory | Severity | Package |
|---|---|---|
| [GHSA-2m5v-pch6-74hx](https://github.com/advisories/GHSA-2m5v-pch6-74hx) — TLS certificate validation bypass via dropped tls options in Agent | high | `undici` |
| [GHSA-qrxm-fqhp-jwvm](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm) — denial of service via TLS 1.2 certificate-changing renegotiation | high | `undici` |
| [GHSA-v9p9-hfj2-hcw8](https://github.com/advisories/GHSA-v9p9-hfj2-hcw8) — unhandled exception in the WebSocket client (`server_max_window_bits`) | high | `undici` |
| [GHSA-vrm6-8vpv-qv8q](https://github.com/advisories/GHSA-vrm6-8vpv-qv8q) — unbounded memory in WebSocket permessage-deflate decompression | high | `undici` |
| [GHSA-vxpw-j846-p89q](https://github.com/advisories/GHSA-vxpw-j846-p89q) — WebSocket client denial of service via fragment count bypass | high | `undici` |
| [GHSA-2mjp-6q6p-2qxm](https://github.com/advisories/GHSA-2mjp-6q6p-2qxm) — HTTP request/response smuggling | moderate | `undici` |
| [GHSA-4992-7rv2-5pvq](https://github.com/advisories/GHSA-4992-7rv2-5pvq) — CRLF injection via the `upgrade` option | moderate | `undici` |
| [GHSA-8xcm-r25x-g524](https://github.com/advisories/GHSA-8xcm-r25x-g524) — response desynchronization via the retry interceptor | moderate | `undici` |
| [GHSA-9fm3-97px-rjf6](https://github.com/advisories/GHSA-9fm3-97px-rjf6) — WebSocket client denial of service via unbounded PONG buffering | moderate | `undici` |
| [GHSA-g9mf-h72j-4rw9](https://github.com/advisories/GHSA-g9mf-h72j-4rw9) — unbounded decompression chain via `Content-Encoding` | moderate | `undici` |
| [GHSA-m8rv-5g2x-5cg5](https://github.com/advisories/GHSA-m8rv-5g2x-5cg5) — CRLF injection via a blob-like body `type` | moderate | `undici` |
| [GHSA-p88m-4jfj-68fv](https://github.com/advisories/GHSA-p88m-4jfj-68fv) — header injection via `Set-Cookie` percent-decoding | moderate | `undici` |
| [GHSA-v3r7-h72x-cjcm](https://github.com/advisories/GHSA-v3r7-h72x-cjcm) — cookie attribute injection via unsanitized domain | moderate | `undici` |
| [GHSA-x8mw-p69m-v3mx](https://github.com/advisories/GHSA-x8mw-p69m-v3mx) — denial of service via a prototype-named multipart header | high | `@fastify/busboy` (a dependency of undici 5) |
| [GHSA-gxm5-99cw-xjw9](https://github.com/advisories/GHSA-gxm5-99cw-xjw9) — CRLF injection via multipart `Content-Disposition` | moderate | `@fastify/busboy` |

Three low advisories in the same undici release are below the gate. The 17
`@ai-sdk/*` packages and `ai` are flagged only because they depend on
`@ai-sdk/provider-utils`.

**What the advisories can reach here.** An assessment from reading the code,
not a test. `@ai-sdk/provider-utils` loads undici only for fetches of URLs it
has to validate first — a file a model message refers to by URL, and the
redirects that follow — which it sends through an undici `Agent` with a DNS
check. Requests to the model APIs themselves use the global `fetch`. PixelCheck
sends screenshots to the model as image data, not as URLs, and nothing in its
own source imports undici; none of the code paths it uses is known to reach the
validated-URL fetch.

**When it clears.** `@browserbasehq/stagehand` 4 no longer depends on the AI
SDK provider packages, so moving to it removes the whole chain; that move is
planned separately because it changes the browser automation layer. If
`@ai-sdk/provider-utils` drops undici 5 first, the installed-tree audit stops
matching these entries and fails until they are removed from
`scripts/check-audit.ts` and from this section. If 2027-03-07 arrives first,
the gate fails and the entries are renewed here with a reason, or the chain is
gone.

## Known low advisories (2026-06-02 audit)

A production-grade audit flagged that the CI comment
overclaimed "0 vulnerabilities" when `npm audit` actually reports LOW
advisories. Reproduce with `npm audit` (full tree) and
`npm audit --omit=dev` (shipped tree).

**State on 2026-12-21:** `npm audit --omit=dev` on the repository's lockfile
reports no advisories at any level. The 17 low advisories below no longer
appear for the pinned `@ai-sdk/provider-utils` 3.0.30. The rest of this
section is the 2026-06-02 record, kept for why the override was not taken.
A fresh install is a different tree; see "Accepted with an expiry" above.

### Production tree on 2026-06-02 — 17 low, 1 root cause

All 17 low advisories in the **production** tree traced to a single
upstream issue and fanned out across the AI-SDK family:

| Advisory | Severity | Affected | Status |
|---|---|---|---|
| [`@ai-sdk/provider-utils`](https://github.com/advisories/GHSA-866g-f22w-33x8) — Uncontrolled Resource Consumption | low | `@ai-sdk/provider-utils` and every `@ai-sdk/*` provider + `ai` that depends on it (17 packages) | Accepted, with the fix attempted and reverted — see below |

These are transitive and low severity, so they do not block the build.
Tracked here so the "0 vulnerabilities" claim is never made again without
qualification.

**`npm audit` reports `fixAvailable: true` for all seventeen. It is wrong.**

### Why nothing can move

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

### What the advisory actually reaches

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

### When it clears, and how that will surface

When stagehand moves to the `ai` generation carrying a fixed
`provider-utils`. A `4.0.0-alpha` is published, so the move is underway
upstream.

No manual watch is needed: `.github/dependabot.yml` gives major updates their
own pull requests, so a stable stagehand 4.x arrives as a PR to review.
Taking it means checking that the audit clears at the same time — that is the
point of the upgrade, not a side effect of it.

### Dev-only tree (NOT shipped)

On 2026-12-21, `npm audit` (full tree) reports 16 advisories, 15 moderate and
1 high, all in development tools and what they pull in:

| Tool (direct dev dependency) | Through | Highest severity |
|---|---|---|
| `@cyclonedx/cyclonedx-npm` (SBOM) | `@cyclonedx/cyclonedx-library`, `libxmljs2`, `node-gyp`, `make-fetch-happen`, `cacache`, `glob`, `minimatch`, `tar` | high (`tar`) |
| `license-checker` | `read-installed`, `read-package-json`, `glob`, `minimatch` | moderate |
| `typedoc` | `minimatch` | moderate |
| `vitest`, `@vitest/coverage-v8` | `@vitest/mocker` | moderate |

None of them is in the published package, so the gate, which audits the
shipped tree (`--omit=dev`), is unaffected. They are picked up when
Dependabot updates the tools.

The one dev-only advisory recorded on 2026-06-02, a moderate in
`brace-expansion` (a large numeric range defeats its `max` protection), is
no longer reported.

---

## Dependency Security Practices

- **Weekly automated scans**: GitHub Dependabot opens PRs for new vulns
  (see [.github/dependabot.yml](.github/dependabot.yml))
- **CI gate**: every PR runs `npm run check:audit` as a required check:
  `npm audit --omit=dev` at moderate and above, except for advisories listed
  under "Accepted with an expiry", each named by id and package with an
  expiry date. `moderate` rather than `high` was chosen when the production
  tree reported zero findings at that level; see "Known low advisories" for
  what sits beneath it
- **License compliance**: every PR runs `license-checker` against an
  allowlist (see [docs/THIRD_PARTY_LICENSES.md](docs/THIRD_PARTY_LICENSES.md))
- **SBOM**: release artifacts include a CycloneDX SBOM at
  GitHub Releases
- **Lockfile**: `package-lock.json` is committed; CI runs `npm ci`
  (lockfile-strict)
- **Browser download**: `pixelcheck install`, and `doctor --fix` when the
  browser is missing, download Chromium over HTTPS. The headless browser
  comes from `cdn.playwright.dev`, Google's Chrome for Testing bucket or
  Playwright's Microsoft mirror; a redirect to any other host is refused, and
  the archive's size is checked. The full Chromium for `--headed` runs is
  fetched by Playwright's own installer. Neither Playwright nor Chrome for Testing
  publishes a checksum per file, so the download is not checked against one:
  its integrity rests on HTTPS and these hosts, as Playwright's own installer
  does. To use a browser you have checked yourself, point
  `PLAYWRIGHT_BROWSERS_PATH` at it. The archive is written to a new folder
  that only your user can open, and the folder is deleted once the archive
  is unpacked, so another account on the machine cannot replace the archive
  between the download and the unpacking.

---

## The network guard covers MCP tool calls only

Inside an MCP tool call, every request the browser makes goes through
PixelCheck's network guard, which refuses private network and cloud
metadata addresses, and this machine's addresses for a page that came from
elsewhere (the README's Safety section describes it). The command line and
the library run without it:

- In an AI-driven command-line run (`audit`, `explore`, an autonomous
  scenario), a visit the model writes is checked by its address and by the
  page the browser is on when the navigation ends, and nothing after that.
  The page can still send the browser elsewhere with a meta refresh or a
  script, and the requests it makes go out unchecked. PixelCheck looks the
  name up and the browser looks it up again, so a name whose DNS answer
  changes in between reaches what the second answer says.
- The library's `see`, `act`, `extract`, `judge`, `compare` and `diagnose`
  open the address they are given without a check.

So a page opened from the command line or the library can reach a service
on this machine or your network, and show it to the model or put it in a
report.

- Use the command line and the library on sites you own or trust.
- To let an AI browse sites you do not trust, use the MCP server.

Putting the command line and the library behind the guard would refuse the
local and private addresses they open today, which existing setups rely
on. This release keeps that behaviour and states the boundary instead.

---

## While a browser is open: its debugging port

Audits and explorations (`audit_url`, `explore_url` and the CLI),
`extract`, and `act` calls that contain an `act` step drive the browser
through Stagehand, which connects to Chromium's DevTools debugging port.
Chromium opens that port on `127.0.0.1`, without a password, for as long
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
- `see`, `judge`, `compare`, `diagnose`, and `act` calls without an `act`
  step do not open the port: Playwright drives their browser through a
  pipe.

---

## Scope

This policy covers vulnerabilities in:

- The `pixelcheck` source code (CLI, MCP server, library)
- The Node.js modules we directly publish under `dist/`
- Our `package.json` direct + transitive dependencies (where we have
  upgrade authority)

This policy **does not** cover:

- Vulnerabilities in **Anthropic Claude API** infrastructure (report to
  Anthropic directly)
- Vulnerabilities in **Chromium** (report upstream to the Chromium
  Security team)
- Issues in user-supplied scenarios / personas (user responsibility)
- Issues in audited target sites (user responsibility)

---

## Privacy / Data Handling

For data-handling concerns (what data is collected, where it is sent,
retention), see [PRIVACY.md](PRIVACY.md).

---

**Last updated**: 2026-05-01 (initial draft)
**Policy owner**: project maintainers
