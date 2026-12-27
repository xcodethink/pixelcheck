# Privacy & Data Handling

`pixelcheck` runs **on your machine** and acts on behalf of you, the
operator. This document explains what data the tool processes, where it
goes, and how to control it.

This is the v1.0 commitment; v2.0+ will follow the same disclosure unless
explicitly noted in [MIGRATION.md](MIGRATION.md).

---

## Table of contents

- [Summary](#summary)
- [What data the tool sees](#what-data-the-tool-sees)
- [Where data is stored](#where-data-is-stored)
- [What data leaves your machine](#what-data-leaves-your-machine)
- [Data minimization controls](#data-minimization-controls)
- [Retention + deletion](#retention--deletion)
- [Telemetry](#telemetry)
- [GDPR / CCPA position](#gdpr--ccpa-position)
- [User consent](#user-consent)
- [Reporting privacy concerns](#reporting-privacy-concerns)

---

## Summary

| Question | Answer |
|---|---|
| Does it call home / phone home? | **No.** Zero telemetry. |
| Does it log user data without consent? | **No.** First-run prompt explicitly informs the user data leaves the machine via Anthropic API. |
| Where is data stored? | **Locally**, in the project's `reports/` directory + `~/.pixelcheck/` cache (legacy `~/.ai-browser-auditor/` still resolved via `AUDIT_HOME` alias). |
| What leaves your machine? | Page screenshots + DOM + LLM prompts → Claude API only. URLs / metadata never logged anywhere else. |
| Default behaviour for sensitive inputs? | **Password, token, key and card fields are masked before screenshots** (on by default), except in the screenshots computer use works from; see below. |
| GDPR / CCPA scope | You (the operator) are the **data controller**. We ship the tool; we never receive your audit data. |

---

## What data the tool sees

When you run `pixelcheck run` (legacy alias `ai-audit run`) against a target site, the tool:

1. **Launches a headless Chromium** via Playwright on your machine.
2. **Navigates to the target URL(s)** as defined in your scenarios.
3. **Captures screenshots** (full page + 5 viewport segments per page) for vision-based analysis.
4. **Extracts DOM summaries** (tag tree + interactive elements) for LLM context.
5. **Sends screenshots + DOM + your prompts** to the Anthropic Claude API for evaluation.
6. **Receives + stores the LLM's response** locally as part of `audit.json` / `audit.html` / per-step artifacts.

The tool does **not**:

- Log URLs / DOM / screenshots to any third-party service other than Anthropic API
- Persist your `ANTHROPIC_API_KEY` or similar secrets to disk (the auditor's
  built-in [secrets redaction](docs/decisions/ADR-006-secrets-redaction.md)
  scrubs them from log output)
- Send anonymous telemetry pings on startup, error, or shutdown

---

## Where data is stored

All on your local filesystem:

| Path | What's there | Permissions | Retention default |
|---|---|---|---|
| `<projectDir>/reports/<runId>/` | Per-run artifacts: audit.json, audit.html, audit.pdf, audit.sarif, screenshots, console.log | `0700` (owner-only) | Forever (manual delete) |
| `~/.pixelcheck/result-cache.db` | Memoised LLM results to avoid re-burning vision tokens | `0600` | TTL 24h, auto-pruned |
| `~/.pixelcheck/cost-ledger.json` | Daily cost counter for budget enforcement | `0600` | TTL 30d, auto-pruned |
| `~/.pixelcheck/plan-cache.db` | Cached autonomous plans by site host + DOM hash | `0600` | TTL 7d, auto-pruned |
| `~/.pixelcheck/memory.db` | Per-site facts learned across runs | `0600` | TTL 30d, auto-pruned |
| `~/.pixelcheck/profiles/<name>/` | Only when a call passes `profile`: the cookies and page storage of that browser session, so its sign-ins. Not encrypted; use test accounts | `0700` | Until you delete it with the action `forget` of the MCP tool `session` |
| `~/.pixelcheck/secrets.json` | Only after `pixelcheck secret add`: the names you gave your passwords, the site of each, and which password store it is in, or the reference to its item in 1Password. The user names and passwords are not in it: they are in the password store of your system or in 1Password | `0600` | Until `pixelcheck secret remove` |
| `~/.pixelcheck/exports/` | Only when the MCP tool `session` was called with `export` and no `folder`: screenshots, page addresses, headings, links, what was done, and network calls without their values. Until an export, this record is only in the server's memory | `0700` | Forever (manual delete) |
| `~/.pixelcheck/run/` | Which browser sessions are open: their names, process ids and profile names | `0700` | Until the session closes |
| `~/.pixelcheck/jobs/<id>/` | Only when an MCP call takes longer than 45 seconds: how far it was and its reply, which can hold text of the page | `0700` | 30d, auto-pruned |
| `~/.pixelcheck/consent.json` | Records that you acknowledged the first-run consent prompt | `0600` | Forever (delete to re-prompt) |
| `~/.pixelcheck/notices/page-content-sent-to-model` | Records when the MCP server showed its one-time note on where page content goes; not a record of consent | `0600` | Forever (delete to see the note again) |

`~/.pixelcheck/` itself and its per-call folders (`sees/`, `acts/`,
`extracts/`, `judges/`, `compares/`, `diagnoses/`) are `0700`. Versions
before this change created the databases and ledger readable by other
users; the MCP server and the CLI now remove that access when they start.
On Windows these mode bits do not apply.

`<projectDir>` defaults to your shell `cwd` when you ran `pixelcheck run`
(or the legacy alias `ai-audit run`). You can override the report
destination with `--out <dir>`.

The `~/.pixelcheck/` cache root is overridable via `PIXELCHECK_HOME=/some/path`
(legacy alias `AUDIT_HOME` still honoured for users upgrading from v0.x;
slated for removal in v2.0 per [DEPRECATION-POLICY.md](docs/DEPRECATION-POLICY.md)).

### What a report folder holds besides the report

Each audit unit's folder under `reports/<runId>/` can also hold:

| File | What it is | What is removed |
|---|---|---|
| `network.har` | Every request and response the unit made | The `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization` headers, and the values of other credential headers (`X-API-Key`, `X-Auth-Token`, ...); credentials in addresses (token and signature parameters, `user:pass@`); fields whose name marks a credential (`password`, `access_token`, `otp`, ...) in form, multipart and JSON request bodies and in JSON responses; and every known secret wherever it appears, as typed and in its URL-encoded, form-encoded and JSON forms. Known secrets are `redact_patterns`, the secret environment variables PixelCheck recognises, the variables a scenario read, and the persona's test credentials. Other response bodies (HTML, scripts) are otherwise kept: they are the page. Written `0600`; a recording that cannot be scrubbed is deleted instead of kept. |
| `video/` | A recording of the screen | Nothing. It shows what was on screen, including text typed into fields other than password fields. |
| `trace/trace.zip` | Only with `--trace`: a Playwright trace with page snapshots and every action | Nothing. It records the values typed into fields, passwords included. |
| `user-data/` | Left by earlier versions for scenarios with `persistent_storage: true`: the browser profile | Nothing. It holds the cookies and saved sign-ins of the sites visited, in a form any program that can read the folder can use. `pixelcheck doctor` lists the ones it finds. The profile is now kept in a temporary folder only your user can open, and deleted when the unit ends. |

PixelCheck writes a `.gitignore` containing `*` into each report folder it
writes to (`reports/` by default, and the folders the MCP tools,
calibration and benchmarks use), so `git add .` does not commit reports.
It never replaces an existing `.gitignore`, and never writes one into the
folder you run from, your home directory, a folder above either, or the
top of a git repository. Delete it if you do want reports committed.

---

## What data leaves your machine

**Only one outbound network destination**: `api.anthropic.com`.

Data sent to Claude API per audit step:

- Page screenshots (full-page + viewport segments) — base64-encoded in the request body
- DOM summary text (tag tree + visible text + interactive element hints)
- Your scenario step text (prompts you wrote)
- Persona profile fields you defined (locale, age band, etc — no PII unless you put it there)
- Model name + max_tokens

Data **NOT** sent to Anthropic:

- Your `ANTHROPIC_API_KEY` (used to authenticate; not echoed in payloads)
- Filesystem paths
- Other env vars on your shell
- History of past audits (each call is independent)

Anthropic's processing of this data is governed by their published policy:

- **Anthropic Privacy Policy**: https://www.anthropic.com/privacy
- **Anthropic Usage Policies**: https://www.anthropic.com/legal/usage-policies
- **API data usage**: Anthropic states API inputs are **not used for training** by default for customers on paid tiers. Confirm your specific tier's terms in the [Anthropic Trust Center](https://trust.anthropic.com/).

---

## Data minimization controls

### Session values and addresses in tool results (default ON)

`see`, `act`, `extract` and `diagnose` return diagnostics about the page
(cookies, storage, network requests, popups) to the calling model, which
keeps them in its transcript. By default:

- every cookie value is `[REDACTED]`; the name, domain, path, expiry and
  `HttpOnly` / `Secure` / `SameSite` flags are kept;
- every `localStorage` / `sessionStorage` value is `[REDACTED:<length>]`
  and is not read out of the page;
- network and popup addresses have token, signature, session and similar
  parameter values replaced by `[redacted]` and `user:pass@` removed, and
  popup text has credential-shaped values (JWTs, cloud and API keys)
  replaced. The same applies to every log line.

For debugging only, `AUDIT_WHITEBOX_RAW_VALUES=1` returns cookie and
storage values, except under names such as `session`, `token` or
`password`. It is read from the environment, never from a tool argument.

### Password / secret input redaction (default ON)

Before each screenshot it saves or sends, PixelCheck replaces the
contents of `<input type="password">`, fields with a password, one-time
code or card `autocomplete` value, and fields whose name, id,
`autocomplete`, placeholder or label names a password, PIN, token,
session, key, card or similar secret (the same list that masks field values in the
page summary) with `********`, and puts the values back right after. This
covers the screenshots of `see`, `act`, `extract`, `judge`, `compare` and
`diagnose`, and the step, visual-check and failure screenshots of an
audit run, so the image sent to Claude shows the mask, not the value.

Not masked: the screenshots the model works from while it operates the
page itself, in a `computer_use` step, the computer-use fallback of an
`act` step and an autonomous scenario. There a password field shows dots,
as the browser draws it, and other fields show what they hold. Text on
the page outside form fields is not masked anywhere. A field inside a
closed shadow root is masked in Chromium only, where the browser's
developer protocol reaches it. The choice a drop-down list (`<select>`)
shows is masked in the page summary, not in a screenshot.

To disable (e.g., a test fixture page where redaction would interfere
with the audit), set `AUDIT_REDACT_INPUTS=0`, or for an audit run:

```bash
ai-audit run --no-redact-inputs
```

### Passwords filled in for the calling AI (`fill_secret`)

The step `fill_secret` of `act` fills in a password you added with
`pixelcheck secret add`. PixelCheck fetches it from the password store of
your system, or from 1Password, each time, types it into the page and keeps
it in memory until
the server stops, to take it out of everything it says and writes: replies,
logs, reports, saved tests and exports, as it is and encoded for an address,
in Base64, in JSON and in HTML. The calling AI gets neither the password nor
its length. The field is masked in screenshots whatever its type and name,
and PixelCheck does not type at all while `AUDIT_REDACT_INPUTS=0` is set.
The site itself gets the password, as when you type it.

### While a person has the browser (`handoff`)

From the call to the MCP tool `handoff` until the person is done,
PixelCheck takes no screenshot of that browser and records no console
message, request, dialog, address or key, so a password typed there is in
no tool result, log or file of PixelCheck. When it is over, the calling
model sees the page that is open then, with password fields masked as
above. A session with a `profile` keeps the cookies and storage the sites
have set, as always.

### Restricting which URLs to audit

Don't run `ai-audit` against pages that contain user PII, financial
records, medical data, or any data outside your audit scope. The tool
will faithfully send what it sees to Claude API; it can't know which
elements you consider sensitive.

For internal pages with sensitive content, consider:

- Running against a **staging environment** stripped of real user data
- Using **synthetic test accounts** (no real PII)
- Adding `exclude:` selectors to your `assert_a11y` step to skip
  sensitive components

### Skipping screenshots entirely

```bash
ai-audit run --no-screenshots
```

Disables visual capture entirely. Vision-based primitives (`see` /
`judge` / `compare`) will fail without screenshots, so this is suitable
only for pure DOM / a11y audits.

### Scoping the artifact dir

```bash
ai-audit run --out /tmp/short-lived-audit
```

Stores all per-run artifacts under `--out`. Combined with `tmpfs` (Linux)
or RAM-backed filesystems, you can ensure artifacts never touch persistent
storage.

---

## Retention + deletion

### Per-run artifact retention

`<projectDir>/reports/<runId>/` is **never auto-deleted**. You decide.
Manual cleanup:

```bash
# Delete a single run
rm -rf reports/<runId>

# Delete all runs older than 30 days
find reports/ -maxdepth 1 -type d -mtime +30 -exec rm -rf {} \;
```

### Cache retention (auto-pruned)

| Cache | TTL | Override |
|---|---|---|
| Result cache (LLM memoization) | 24 hours | `AUDIT_RESULT_CACHE_TTL_MS` |
| Cost ledger | 30 days (rolling) | hard-coded; rolls over on read |
| Plan cache | 7 days per entry | `AUDIT_PLAN_CACHE_TTL_DAYS` |
| Memory (per-site facts) | 30 days | `AUDIT_MEMORY_TTL_DAYS` |

To wipe ALL local cache state:

```bash
rm -rf ~/.pixelcheck/
# (also wipe the legacy backward-compat path if you upgraded from v0.x)
rm -rf ~/.ai-browser-auditor/
```

The next run will rebuild from scratch (slower for the first audit;
subsequent runs catch up).

### Right to be forgotten (GDPR Article 17)

If you audited a page that included data subject to a deletion request:

1. Delete the per-run report directory: `rm -rf reports/<runId>`
2. Wipe the result cache: `rm ~/.pixelcheck/result-cache.db`
3. Wipe the memory db (if the page contributed facts): `rm ~/.pixelcheck/memory.db`
4. Delete the saved profiles that were signed in there, with the action
   `forget` of the MCP tool `session`
5. (Optional) Forward the deletion request to Anthropic per their published
   process: https://www.anthropic.com/privacy#user-rights

The tool itself never retains the data once deleted from these locations.

---

## Telemetry

**Zero telemetry.** v1.0 sends NO anonymous usage / crash / performance
pings to any server other than Anthropic API for the audit calls you
explicitly trigger.

If telemetry is added in v1.x or v2.0+ it will:

- Be **opt-in by default** (off until user explicitly enables)
- Document exactly what fields are sent (no URLs / no audit content)
- Provide both env-var (`AI_BROWSER_AUDITOR_TELEMETRY=off`) and CLI flag opt-out
- Be announced in [MIGRATION.md](MIGRATION.md) under the release that adds it

---

## GDPR / CCPA position

You (the operator running `ai-audit`) are the **data controller** under
GDPR / CCPA / similar regimes. The auditor is a tool you run locally; we
(the project maintainers) are not in your data path.

Specifically:

- **We** (the maintainers, `xcodethink`) **never see your audit data**. The
  tool runs entirely on your infrastructure. We have no logging, telemetry,
  or remote-config mechanism.
- **Anthropic** is your **subprocessor** when you call the Claude API.
  Their published terms govern that processing; they document their
  GDPR / CCPA stance at the links above.
- **You** are the controller for any data sent to / received from Anthropic
  on your behalf via this tool.

If your jurisdiction or company policy requires:

- A signed Data Processing Agreement (DPA) with the controller — that's
  between you and Anthropic, not the tool maintainers.
- Sub-processor disclosure — Anthropic, Inc. (model inference); cdn.playwright.dev
  (Chromium binary download at install time, no per-run calls).
- Records of processing activities — the audit's `audit.json` includes
  timestamps + URLs + cost; you can use this as your processing log.

---

## User consent

Per industry best practice for tools that send page content to third-party
LLMs, the auditor prompts for explicit consent on first audit run:

```
This will send screenshots + DOM of <https://example.com> to Anthropic
Claude API for evaluation. See PRIVACY.md for what data leaves your
machine. Continue? [y/N]:
```

Acknowledging once writes a marker to `~/.pixelcheck/consent.json`
(version + timestamp + agreed; legacy `~/.ai-browser-auditor/consent.json`
also recognised for users upgrading from v0.x). Subsequent runs do not
re-prompt unless the consent version changes (a major privacy policy
update bumps it).

For non-interactive contexts (CI / MCP server / scripted), bypass the
prompt with:

```bash
AUDIT_AUTO_CONSENT=1 ai-audit run        # env var
ai-audit run --auto-consent              # CLI flag
```

`AUDIT_AUTO_CONSENT=1` writes the same consent marker so subsequent
interactive runs also don't re-prompt. **Do NOT use auto-consent in CI
without first reading this document and ensuring your organization
policy permits it.**

The MCP server cannot ask: a model reads its replies, not you. Instead,
the first successful reply from a tool call that used the model ends with
a one-time note, for the model to pass on, saying that page content
(screenshots, page text, or both) went to the Anthropic API with the
server's `ANTHROPIC_API_KEY`.
The server records that it showed the note in
`~/.pixelcheck/notices/page-content-sent-to-model`, so it appears once.
That file is not a record of consent. `see` without a vision step and
`act` with fixed steps only send nothing and do not trigger the note.

To revoke + re-consent:

```bash
rm ~/.pixelcheck/consent.json ~/.ai-browser-auditor/consent.json 2>/dev/null
```

---

## Reporting privacy concerns

For privacy-sensitive issues (e.g., found a leak, want to discuss DPA):

- See [SECURITY.md](SECURITY.md) — the same private-disclosure channel
  (GitHub Security Advisories) handles privacy reports.
- For Anthropic API usage / data deletion requests at Anthropic's side:
  https://www.anthropic.com/privacy

---

**Last updated**: 2026-05-02
