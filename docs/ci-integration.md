# CI integration

## Goal

After every successful production deployment, run the auditor automatically and post the results to your team. Catch the things traditional CI cannot:

- OAuth chain breakage
- 12-language mixin regressions
- Visual polish regressions vs. baseline
- Stripe webhook misconfigurations
- Admin tab empty-state bugs
- Email deliverability

## GitHub Actions

A ready-to-copy template workflow is at [docs/integration/post-deploy-audit.example.yml](integration/post-deploy-audit.example.yml). Copy it into your app's `.github/workflows/post-deploy-audit.yml` and adjust the trigger / secrets for your environment. The template triggers:

- After a successful deploy workflow on `main` (replace `YOUR-DEPLOY-WORKFLOW` with your actual workflow name)
- Manually via "Run workflow"

### Required secrets

Set these in your GitHub repo Settings → Secrets and variables → Actions:

| Secret | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | For the steps a model does: `act`, `extract`, `observe`, `assert_visual`, `computer_use`. Leave it out when your scenarios have none |
| `TEST_GOOGLE_US`, `TEST_GOOGLE_US_PASSWORD` | Dedicated Google OAuth test account for `01-google-oauth-signup` (US persona) |
| `TEST_GOOGLE_JP`, `TEST_GOOGLE_JP_PASSWORD` | Same for JP persona |
| `SLACK_WEBHOOK` | Optional, for completion notifications |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional Telegram alerts |

If your scenarios depend on app-specific secrets (admin session cookies, Stripe test keys, etc.), add them to the secret list and reference them in your scenario YAMLs.

### How to set Stripe test secrets safely

1. Stripe Dashboard → toggle "Test mode" (top right)
2. Developers → API keys → copy the **Publishable key** (starts with `pk_test_`)
3. Add as repo secret `STRIPE_TEST_PUBLISHABLE_KEY`
4. Never copy the **Secret key** (`sk_test_`) — the auditor doesn't need it; it only fills the public checkout form

The auditor's startup check explicitly **refuses** any key starting with `pk_live_`.

### How to set up the Google OAuth test account

1. Create a brand-new Google account dedicated to audits (e.g. `audit-us-myapp@gmail.com`)
2. Enable 2FA-free recovery email
3. Pre-authorize your OAuth app once manually (otherwise consent screen blocks automation)
4. Add to repo secrets

**Risk**: Google may eventually challenge automation. If you see CAPTCHA or "verify it's you" pages in audit reports, rotate to a new account or run the OAuth scenario less frequently (e.g. weekly instead of per-deploy).

## Exit codes

The CLI emits CI-friendly exit codes:

| Code | Meaning |
|---|---|
| 0 | All scenarios pass |
| 1 | One or more scenarios failed (critical issues or critical step failures), the network guard refused an address a page asked for, or planned units did not run |
| 2 | All scenarios passed but with warn-level issues |
| 3 | Quality-gate regression: overall score below `--min-score` (no hard failure) |

The network guard refuses private and local addresses that your config and
scenarios do not name. The terminal and the report list each one with the
`PIXELCHECK_ALLOW_HOSTS` entry that opens it; set that variable on the job, or
pass `--no-guard` to run without the guard.

A run whose budget is spent starts no more units. It exits 1 also when every
unit that ran passed, since the others were not checked. The terminal and the
reports say how many and why, `audit.json` names them in `not_run`, and
`junit.xml` lists each as skipped.

A hard scenario failure (1) takes precedence over a gate regression (3), which
takes precedence over warnings (2). Code 3 lets CI distinguish a score
regression from a functional failure.

The overall score is the average of the units that were scored. A unit with
no score (a functional scenario with no visual review, or one whose review
failed) is left out rather than counted as 0, and the gate message says how
many units were scored. A run whose scenarios should have given a score and
gave none, for example because the model could not be reached, exits 1. A run
of functional scenarios only is judged by its steps.

GitHub Actions will mark the job as failed for non-zero codes. You may want to allow exit code 2 to pass (warning-only) in your workflow:

```yaml
continue-on-error: true   # only if you want warn-only runs to not block the pipeline
```

## Artifact structure

After each run, the workflow uploads:

- `audit-report-<run_id>` — full `reports/<run_id>/` directory including JSON, HTML, screenshots, video, HAR, console logs
- `visual-baselines` — only on `main`, the snapshotted baseline directory for next-run diffing

To inspect a failure: download the artifact, open `audit.html` in a browser, click any screenshot to enlarge, watch the video for the failed unit.

## Per-PR audit (optional)

For preview deployments, you can run a smaller subset on every PR. Add a job that runs only your smoke scenario with one persona, with a tighter budget:

```yaml
- name: Quick audit (PR)
  if: github.event_name == 'pull_request'
  run: |
    npx pixelcheck run \
      --scenario 00-infra-smoke \
      --persona us-english-free-mobile \
      --budget 0.50 \
      --tag pr-${{ github.event.pull_request.number }}
```

## Cost management

A scenario without model steps costs nothing. For the others, run one scenario
with one persona and read the cost in the terminal or in `audit.json`, then
multiply by the number of units.

`budget_usd` in `config.yaml` (default 3) or `--budget` keeps new units from
starting once a run has spent that much. If that leaves units out, the run
exits 1. `AUDIT_COST_MAX_RUN_USD` (default 5) and `AUDIT_COST_MAX_DAILY_USD`
(default 50) stop the model calls themselves.

## Slack / Telegram notifications

Set `SLACK_WEBHOOK` or `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` env. The runner posts a summary at the end of every run:

```
[FAIL] AI Audit 2026-04-11_143022_post-deploy
Project: YourApp
Pass: 24 | Warn: 2 | Fail: 1
Critical issues: 1
Total cost: $1.342
Duration: 487.2s
```

To run a failing unit again on your machine, use its scenario and persona:
`pixelcheck run --scenario <id> --persona <id>`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| The run stops with "Stagehand not installed" | A scenario has a natural-language step (`act`, `extract`, `observe`), and the optional component is not on the runner. Add `npx pixelcheck install agent` before the run |
| OAuth scenarios fail with "captcha" | Google challenged the test account; rotate or rerun later |
| Localization scenario reports false English mixins | Brand names like your product name should be in the critic's exempt list — verify the prompt template |
| The run says that planned units did not run | The budget was spent before they could start. Increase `--budget` or use `--scenario` to filter |
| Same scenario flaky across runs | Increase `retry` on the unstable step, or add `wait_for` before it |
