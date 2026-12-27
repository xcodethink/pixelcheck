# Frequently Asked Questions

For installation, see [docs/INSTALLATION.md](docs/INSTALLATION.md). For an
error message, see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

- [API key and cost](#api-key-and-cost)
- [Scenarios and personas](#scenarios-and-personas)
- [Reports](#reports)
- [Privacy](#privacy)
- [Platforms](#platforms)

---

## API key and cost

### Do I need an API key?

Not for use from an AI assistant such as Claude Code, Cursor or Codex. The
MCP tools open the page and hand your assistant what it needs, and the
assistant does the looking and judging itself. That includes `judge`,
`compare`, `diagnose`, `extract`, `audit_url` and `explore_url`.

On the command line, a key is needed only where PixelCheck has to call a
model by itself:

| Needs `ANTHROPIC_API_KEY` | Does not |
|---|---|
| `pixelcheck run` with a step `act`, `extract`, `observe`, `assert_visual` or `computer_use`, or an autonomous scenario | `pixelcheck run` with scenarios made of the other steps |
| `pixelcheck explore`, `benchmark`, `calibrate` | `pixelcheck test`, `record`, `open`, `see`, `click` and the other commands for one page |

A run that needs a key and has none stops before it opens a browser, and
names the scenarios and steps that need it.

Get a key at [console.anthropic.com](https://console.anthropic.com) and set
it in the shell or in the project's `.env`:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
pixelcheck doctor
```

### What does an audit cost?

Without a key: nothing beyond your assistant's own usage.

With one, it depends on the number of units (scenarios × personas), on the
steps that use a model and on the models. The terminal shows the cost of a
run at the end, and `audit.json` has it per unit. Run one scenario with one
persona first, and multiply.

Three limits stop a run that gets expensive:

| Limit | Default | What it does |
|---|---|---|
| `budget_usd` in `config.yaml`, or `--budget` | 3 USD | No new unit starts once the run has spent this |
| `AUDIT_COST_MAX_RUN_USD` | 5 USD | No further model call in this run |
| `AUDIT_COST_MAX_DAILY_USD` | 50 USD | No further model call today (UTC), over all runs |

See [Cost Guard](README.md#cost-guard).

### My audit stopped with `BudgetExceededError`

One of the last two limits was reached. The units that were done are in the
report. Raise the limit named in the message, or wait for the next UTC day if
it is the daily one, and run the rest with `--scenario <id> --persona <id>`.

### Can I use another model provider?

From an AI assistant, yes: whatever model your assistant uses does the
judging. Where PixelCheck calls a model itself, it calls Anthropic's API. You
can choose the Claude model for each job under `models:` in `config.yaml`.

### How do I run in CI without a key?

Write scenarios of fixed steps:

```yaml
id: home
name: Home page
priority: P1
goal: The home page opens and has no accessibility problems
applies_to:
  personas: [us-english-free-mobile]
scoring_dimensions: [completion]
steps:
  - id: open
    type: visit
    url: https://example.com
  - id: heading
    type: assert_dom
    selector: h1
  - id: accessibility
    type: assert_a11y
    standard: wcag22aa
  - id: picture
    type: screenshot
```

Such a run sends nothing to a model, costs nothing and asks for no consent.
For your own Playwright tests there is `pixelcheck test`; see
[Running Tests](README.md#running-tests).

---

## Scenarios and personas

### What is the difference?

A **scenario** is what to do on the site, such as signing up. It is a file in
`scenarios/`. A **persona** is who does it: a device, a language, a country
and what that person expects. It is a file in `personas/`.

Each scenario runs once for each persona it applies to. One such pair is a
**unit**: three scenarios for five personas are 15 units.

### How do I write my first scenario?

`pixelcheck init` asks a few questions and writes a project with a first
scenario. Change its address and steps, check it with
`pixelcheck run --dry-run`, then run it. The format is in
[docs/writing-scenarios.md](docs/writing-scenarios.md).

### How do I add a persona?

Put a file in the project's `personas/` folder. A project without that folder
uses the 19 personas that come with PixelCheck. The format is in
[docs/writing-personas.md](docs/writing-personas.md).

### Can I run only some of them?

Yes. Both options can be repeated:

```bash
pixelcheck run --scenario login --scenario signup \
               --persona us-english-free-mobile --persona jp-japanese-pro-desktop
```

---

## Reports

### Where are they?

In `reports/<runId>/` under the folder you run in; `--out <dir>` changes that.

| File | What it is |
|---|---|
| `audit.html` | The report to read first |
| `audit-explorer.html` | The same results, with filters |
| `audit.pdf` | A summary to pass on; `--no-pdf` leaves it out |
| `summary.md` | A short overview |
| `audit.json` | Everything, for programs |
| `<persona>__<scenario>/` | The evidence of one unit: screenshots, video, console and network log |

In CI there are also `junit.xml`, `audit.sarif`, `audit.jsonl` and
`github-annotations.txt`. `--ci-format` chooses them anywhere.

### How do I use it in CI?

[docs/ci-integration.md](docs/ci-integration.md) has a workflow to copy.
Decide by the exit code:

| Code | Meaning |
|---|---|
| 0 | Everything passed |
| 1 | A scenario failed, the run could not be done, or a page asked for an address that the network guard refused |
| 2 | Passed, with findings |
| 3 | The overall score is below `--min-score` |

### How do I compare two runs?

```bash
pixelcheck diff <runA> <runB> --format markdown   # what changed between two runs
pixelcheck trends                                 # all runs, as reports/trends.html
```

Compare scores of the same kind only. A model does not give the same page
exactly the same score twice, and an audit your assistant did is scored by
another judge than one done with a key.

---

## Privacy

### What leaves my machine?

What the tools reply goes to the AI assistant that calls them, and so to its
provider. When a call uses a model with your `ANTHROPIC_API_KEY`, pictures and
text of the page also go to the Anthropic API. PixelCheck sends no telemetry.
[PRIVACY.md](PRIVACY.md) lists everything, including the few services that
single features use.

### Why does it ask for my consent?

`pixelcheck run` asks once before it sends page content to the Anthropic API.
A run without a model step does not ask. In CI, where nobody can answer, set
`AUDIT_AUTO_CONSENT=1` after you have read
[PRIVACY.md](PRIVACY.md#user-consent).

### Are passwords in the screenshots?

Fields for passwords, tokens, keys and card numbers are masked in screenshots
and page summaries. Two exceptions: the screenshots a model works from while it
operates the page by itself, and text on the page that is not in a field. See
[PRIVACY.md](PRIVACY.md#password--secret-input-redaction-default-on).

### How do I delete old data?

Delete folders in `reports/` yourself; PixelCheck never does. Its own folder,
`~/.pixelcheck/`, cleans itself, mostly after 30 days, and
`pixelcheck prune` does it at once. See
[PRIVACY.md](PRIVACY.md#retention--deletion).

---

## Platforms

### Which systems work?

macOS (Intel and Apple Silicon), Linux with glibc on x64, such as Ubuntu and
Debian, and Windows on x64 are tested on every change, with Node 22 and 24.
Node 22.12 or later is needed. Linux on ARM64 should work and is not tested.

### Does it run on Alpine Linux?

No. Playwright publishes its browsers only for systems with glibc, and Alpine
uses musl. Use an image based on Debian or Ubuntu;
[docs/INSTALLATION.md](docs/INSTALLATION.md#docker) has a Dockerfile.

### The browser does not start on Linux

Usually a system library is missing. `npx playwright install-deps chromium`
installs them. `pixelcheck doctor` shows the browser's own error.

### Why does the installation take long?

Most of it is the download of a browser. `PLAYWRIGHT_BROWSERS_PATH` puts the
browsers in a folder you can cache between CI runs. For a machine without
internet access, see
[docs/INSTALLATION.md](docs/INSTALLATION.md#machines-without-internet-access).
