# Privacy & Data Handling

`pixelcheck` runs **on your machine** and acts on behalf of you, the
operator. This document explains what data the tool processes, where it
goes, and how to control it.

A change to what is said here is noted in [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md) and
the [CHANGELOG](CHANGELOG.md).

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
| Does it call home? | **No.** There is no telemetry, and the maintainers receive nothing. |
| Who sees the pages it opens? | **The AI that calls it**, such as Claude Code or Cursor: what a tool replies goes where that AI's provider processes your conversation. When a call uses a model with your API key, also the Anthropic API. |
| Does it need an API key? | No. Without one, PixelCheck itself sends page content to no model service. |
| Where is data stored? | **Locally**: in the project's `reports/` folder and in `~/.pixelcheck/`. |
| What about passwords on the page? | **Password, token, key and card fields are masked in screenshots and page summaries** by default, except in the screenshots computer use works from; see below. |
| GDPR / CCPA | You, the operator, are the **data controller**. |

---

## What data the tool sees

PixelCheck opens the pages you or your AI name in a browser on your machine.
It reads what such a page shows and does: its text, headings, controls,
console messages and network addresses, and pictures of it. It keeps these
in files on your machine and gives a part of them to whoever asked:

- **An AI, through the MCP server or the shell commands** (`pixelcheck see`,
  `act` and the others). The reply has the summary of the page, some of its
  text, and the path of the screenshot, which the AI can open. With
  `inline_image`, and in a review your AI does itself, the picture is in the
  reply. All of it becomes part of your conversation with that AI, under the
  terms of its provider.
- **You**, in the reports of `pixelcheck run` and of the audit tools.

A model of the Anthropic API sees the page only when a call uses one: see
[What data leaves your machine](#what-data-leaves-your-machine).

PixelCheck does not write your `ANTHROPIC_API_KEY` or the other secrets it
knows of to disk or into its [log output](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-006-secrets-redaction.md).

---

## Where data is stored

All on your local filesystem:

| Path | What's there | Permissions | Kept for |
|---|---|---|---|
| `<projectDir>/reports/<runId>/` | The report of one audit: `audit.json`, `audit.html`, `audit.pdf`, screenshots, console log, and what the [table below](#what-a-report-folder-holds-besides-the-report) lists. The MCP tools write theirs to `reports/mcp/` and `reports/mcp-explore/` | `0700` (only you) | Until you delete it |
| `<projectDir>/reports/tests/<id>/` | The results of `pixelcheck test` and `run_tests`: the report, and the screenshots and traces of failed tests | `0700` | Until you delete it |
| `<projectDir>/reports/history.db` | Scores and costs of past audits, for `history` and `trends` | as the folder | Until you delete it |
| `~/.pixelcheck/sees/`, `acts/`, `extracts/`, `judges/`, `compares/`, `diagnoses/` | One folder for each call of these tools: screenshots, page diagnostics, and results with text of the page | `0700` | 30 days |
| `~/.pixelcheck/judgements/` | Reviews your AI does itself: what was to be judged, and its answer | `0700` | 30 days |
| `~/.pixelcheck/audits/` | Audits your AI does itself: every step with its address and screenshot | `0700` | 30 days |
| `~/.pixelcheck/result-cache.db` | Results of model calls, so that the same call is not paid for twice | `0600` | 24 hours |
| `~/.pixelcheck/cost-ledger.json` | What model calls cost on each day, for the limits. `cost-ledger.held.json` has what calls under way may still cost | `0600` | 30 days |
| `~/.pixelcheck/plan-cache.db` | Plans of autonomous audits, by site and page structure | `0600` | 7 days |
| `~/.pixelcheck/memory.db` | Facts about a site that autonomous audits learned | `0600` | 30 days |
| `~/.pixelcheck/profiles/<name>/` | Only when a call passes `profile`: the cookies and page storage of that browser session, so its sign-ins. Not encrypted; use test accounts, and leave the folder out of backups and cloud sync | `0700` | Until you delete it with the action `forget` of the MCP tool `session` |
| `~/.pixelcheck/secrets.json` | Only after `pixelcheck secret add`: the names you gave your passwords, the site of each, and which password store it is in, or the reference to its item in 1Password. The user names and passwords are not in it: they are in the password store of your system or in 1Password | `0600` | Until `pixelcheck secret remove` |
| `~/.pixelcheck/daemon/` | For the shell commands (`pixelcheck open`, `click`, ...): which background program serves which project, and its log | `0700` | Until the next one replaces it |
| `~/.pixelcheck/exports/` | Only when the MCP tool `session` was called with `export` and no `folder`: screenshots, page addresses, headings, links, what was done, and network calls without their values. Until an export, this record is only in the server's memory | `0700` | Until you delete it |
| `~/.pixelcheck/run/` | Which browser sessions are open: their names, process ids and profile names | `0700` | Until the session closes |
| `~/.pixelcheck/jobs/<id>/` | Only when an MCP call takes longer than 45 seconds: how far it was and its reply, which can hold text of the page | `0700` | 30 days |
| `~/.pixelcheck/consent.json` | That you agreed to the question `pixelcheck run` asks once | `0600` | Until you delete it; then it asks again |
| `~/.pixelcheck/notices/page-content-sent-to-model` | When the MCP server showed its one-time note on where page content goes; not a record of consent | `0600` | Until you delete it; then the note comes again |
| `~/.pixelcheck/.env` | Only if you made it: your own settings and keys | `0600` | Until you delete it |

The times in days are kept by deleting: the MCP server looks for old call
folders once a day when it starts, `pixelcheck prune` does it at once, and
the caches drop old entries when they write a new one. Set another time with
the variables under [Artifact retention](README.md#artifact-retention).

`~/.pixelcheck/` is only yours (`0700`). Early versions created the
databases and the ledger readable by other users of the machine; the MCP
server and the command line remove that access when they start. On Windows
these permission bits do not apply.

A browser session without a `profile`, and every single call, uses a
temporary browser profile that is deleted when the browser closes.

`<projectDir>` is the folder you run `pixelcheck run` in, or the one the MCP
server was started in; `--out <dir>` puts the reports of a run elsewhere.
`PIXELCHECK_HOME=/some/path` moves all of `~/.pixelcheck/`.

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

**To the pages you open**: what a browser sends to a site, and what you or
your AI type there.

**To the AI that calls PixelCheck**: the replies of its tools, as described
[above](#what-data-the-tool-sees). PixelCheck does not send them anywhere
itself; your AI client does.

**To `api.anthropic.com`**, with your `ANTHROPIC_API_KEY`, only when a model
does the work: `pixelcheck run` with steps that need one, `explore`,
`benchmark` and `calibrate`, an `act` step in words, a `note` step, and, when
the server has a key, `judge`, `compare`, `diagnose`, `extract`, `audit_url`,
`explore_url` and `see` with a `goal`. Such requests hold:

- pictures of the page;
- a summary of the page: its visible text and controls;
- the text of your scenario step or your question;
- the fields of the persona, such as its language and country;
- the address of the page, without the values of tokens and signatures in it.

They hold no file paths, no other environment variables and nothing of
earlier audits, apart from facts about the same site in `memory.db` for
autonomous audits.

**Elsewhere, only for a feature you use:**

| Where | When | What |
|---|---|---|
| `cdn.playwright.dev` and its mirrors | `npm install`, `pixelcheck install`, `pixelcheck doctor --fix` | Downloads of browsers |
| Your npm registry | `pixelcheck install agent` | Downloads the component for steps in words |
| `api.mail.tm` | A scenario with a `check_email` step | A temporary mailbox is made and read there. Mail sent to it is on that service |
| Slack, Telegram | After `pixelcheck run`, when `SLACK_WEBHOOK`, or `TELEGRAM_BOT_TOKEN` with `TELEGRAM_CHAT_ID`, is set | The name of the project, the counts and the cost of the run |
| 1Password | You added a password with `--op` | The `op` program on your machine fetches the item |

Anthropic's processing of what it receives is governed by its published policy:

- **Anthropic Privacy Policy**: https://www.anthropic.com/privacy
- **Anthropic Usage Policies**: https://www.anthropic.com/legal/usage-policies
- **Whether inputs are used for training**, and for how long they are kept:
  see the terms of your plan in the [Anthropic Trust Center](https://trust.anthropic.com/).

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
- the page's address (except for values the call itself gave), network and
  popup addresses have token, signature, session and similar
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
pixelcheck run --no-redact-inputs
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

Don't open pages that hold personal data, financial records or medical data
of other people unless your AI's provider may see them. PixelCheck passes on
what the page shows; it cannot know which text you consider sensitive.

For internal pages with sensitive content:

- use a **staging environment** without real user data;
- use **test accounts**;
- check with fixed steps only: `pixelcheck test`, and scenarios made of
  `visit`, `wait_for`, `assert_dom`, `assert_a11y` and `screenshot`, send
  nothing to a model and need no key.

### Scoping the artifact dir

```bash
pixelcheck run --out /path/to/another/folder
```

`PIXELCHECK_HOME` does the same for everything in `~/.pixelcheck/`. With a
folder in memory, such as `tmpfs` on Linux, nothing is written to a disk.

---

## Retention + deletion

### Reports

`<projectDir>/reports/<runId>/` is **never deleted for you**:

```bash
# Delete a single run
rm -rf reports/<runId>

# Delete all runs older than 30 days
find reports/ -maxdepth 1 -type d -mtime +30 -exec rm -rf {} \;
```

### Everything in `~/.pixelcheck/`

[The table above](#where-data-is-stored) says how long each thing is kept.
A password added with `pixelcheck secret add` stays in the password store of
your system: run `pixelcheck secret remove <name>` before you delete the
folder.

To delete all of it, with the saved sign-ins, the spend history and your own `.env` there:

```bash
rm -rf ~/.pixelcheck/
```

### Right to be forgotten (GDPR Article 17)

If you audited a page that included data subject to a deletion request:

1. Delete the per-run report directory: `rm -rf reports/<runId>`
2. Delete the call folders in `~/.pixelcheck/`: `sees`, `acts`, `extracts`,
   `judges`, `compares`, `diagnoses`, `judgements`, `audits`, `jobs` and
   `exports`
3. Delete the caches there: `result-cache.db`, `plan-cache.db` and
   `memory.db`, with the `-wal` and `-shm` files next to them
4. Delete the saved profiles that were signed in there, with the action
   `forget` of the MCP tool `session`
5. Forward the request to the provider of your AI, and to Anthropic if a
   call used an API key: https://www.anthropic.com/privacy

The tool itself never retains the data once deleted from these locations.

---

## Telemetry

**There is none.** PixelCheck sends no usage, crash or performance data to
anyone. If that ever changes, it will be off until you turn it on, and
[MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md) will say exactly what is sent.

---

## GDPR / CCPA position

You (the operator running `pixelcheck`) are the **data controller** under
GDPR / CCPA / similar regimes. PixelCheck is a tool you run locally; we
(the project maintainers) are not in your data path.

Specifically:

- **We** (the maintainers, `xcodethink`) **never see your audit data**. The
  tool runs entirely on your infrastructure. We have no logging, telemetry,
  or remote-config mechanism.
- **The provider of the AI that calls PixelCheck** processes the replies of
  its tools for you, under your terms with that provider.
- **Anthropic** is your **processor** when a call uses your API key. Its
  published terms govern that processing.

If your jurisdiction or company policy requires:

- A signed Data Processing Agreement (DPA): that is between you and those
  providers, not the tool's maintainers.
- A list of who receives data: [What data leaves your
  machine](#what-data-leaves-your-machine).
- Records of processing activities: a report's `audit.json` has the times,
  the addresses and the cost.

---

## User consent

`pixelcheck run` asks once before it sends page content to the Anthropic
API. It lists what is sent and what is not, and goes on only after `y`. A run
without a step that needs a model does not ask. Your answer is kept in `~/.pixelcheck/consent.json` (version, time, how you
agreed). It asks again only when what is sent changes.

Where nobody can answer, such as in CI, it refuses to run until you say so:

```bash
AUDIT_AUTO_CONSENT=1 pixelcheck run        # environment variable
pixelcheck run --auto-consent              # option
```

Both write the same file. **Read this document first, and check that your
organization permits it.**

The MCP server cannot ask: a model reads its replies, not you. Instead,
the first successful reply from a tool call that used your API key ends with
a one-time note, for the AI to pass on, saying that page content
(screenshots, page text, or both) went to the Anthropic API with the
server's `ANTHROPIC_API_KEY`.
The server records that it showed the note in
`~/.pixelcheck/notices/page-content-sent-to-model`, so it appears once.
That file is not a record of consent. Without a key, no call sends anything
to the Anthropic API, and the note does not appear.

To take your agreement back:

```bash
rm ~/.pixelcheck/consent.json
```

---

## Reporting privacy concerns

For privacy-sensitive issues (e.g., found a leak, want to discuss DPA):

- See [SECURITY.md](SECURITY.md) — the same private-disclosure channel
  (GitHub Security Advisories) handles privacy reports.
- For Anthropic API usage / data deletion requests at Anthropic's side:
  https://www.anthropic.com/privacy

---

**Last updated**: 2026-12-27
