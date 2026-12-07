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

When `@browserbasehq/stagehand` ships a new minor / patch that bumps
its own internal langsmith / uuid pins, the `overrides` block can be
removed in a follow-up PR (the override is harmless to keep but
unnecessary once upstream catches up).

---

## Accepted with an expiry

### zod 3 — GHSA-mrhx-c7xc-m3w5 (high) — accepted until 2027-01-31

| Advisory | Severity | Affected | Status |
|---|---|---|---|
| [`zod`](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) — memory exhaustion while validating oversized collections | high | `zod` 3.x (direct dependency); `openai` 4.x and `@browserbasehq/stagehand` 3.x are flagged only because they depend on it | Accepted until 2027-01-31; removed by moving to zod 4 |

The advisory covers every zod release below 4.6.6, 3.x included: an array
schema without a length limit, given a very large array whose elements fail
validation, records an issue per failing element with no cap, and the process
can run out of memory.

**Why it is accepted in 2.1.1 rather than fixed.** The fix is zod 4. Moving to
it is a change of its own: about ten source files, and the JSON schemas
published under `docs/schemas/` are generated by `zod-to-json-schema`, which
does not read zod 4, so the generated result contract changes too. That is a
release with its own review, not something to fold into a security patch.
Holding the patch back until then would leave the URL guard bypass it fixes
open in every installed copy for longer.

Importing from `zod/v3` (the compatibility entry inside zod 4) is not a fix
and was ruled out: it would clear the audit while keeping the same parsing
code the advisory describes.

**What the advisory can reach here.** An assessment from reading the code, not
a test. PixelCheck uses zod to parse files on the local disk (project config,
scenarios, personas — including a personas directory an MCP client names —
and calibration and benchmark samples), model output (the vision critic's
verdict and `extract` results), and PixelCheck's own results before returning
them. MCP tool arguments are not parsed against array schemas: `audit_url`
places scalar arguments (the URL, a budget) into a scenario of fixed shape
before validating it. None of these takes an array from the network without it
first passing through a model whose output length is capped, and reaching the
memory exhaustion would need an array far larger than that.

**When it clears.** Moving to zod 4 is planned as the next separate change.
When it lands, `npm audit` reports nothing for zod, the exception stops
matching, and the gate fails until the entry is removed from
`scripts/check-audit.ts` and from this section. If 2027-01-31 arrives first,
the gate fails and the exception is either renewed here with a reason or the
move is finished.

## Known low advisories (2026-06-02 audit)

A production-grade audit flagged that the CI comment
overclaimed "0 vulnerabilities" when `npm audit` actually reports LOW
advisories. For honesty, here is the full current state. Reproduce with
`npm audit` (full tree) and `npm audit --production` (shipped tree).

### Production tree — 17 low, 1 root cause

All 17 low advisories in the **production** tree trace to a single
upstream issue and fan out across the AI-SDK family:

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

### Dev-only tree — 1 moderate (NOT shipped)

`npm audit` (full tree) additionally reports 1 **moderate**:

| Advisory | Severity | Affected | Status |
|---|---|---|---|
| `brace-expansion` — large numeric range defeats the documented `max` DoS protection | moderate | dev-dependency transitive only | **Not in `--production`**, so not shipped to users and not gate-relevant. Picked up on the next dev-dep refresh. |

Because it is absent from the production tree, the
`npm audit --production --audit-level=moderate` gate is unaffected.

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
