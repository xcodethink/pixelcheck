# How GitHub shows the SARIF file

`pixelcheck run` writes `audit.sarif` in CI, for GitHub's code scanning.
`tests/ci-reporters.test.ts` and `tests/integration/playwright/wcag-axe.test.ts`
check the file; this page is about what GitHub makes of it.

[fixture-sarif.json](fixture-sarif.json) is an example with 5 rules and 6
results. `npx tsx scripts/gen-sarif-fixture.ts` writes it again, and a test
fails when it is not what `pixelcheck run` writes today.

## What was checked, and what was not

| Date | What | Result |
|---|---|---|
| 2026-12-27 | The example against the SARIF 2.1.0 schema of OASIS | Valid |
| 2026-12-27 | The example against what [GitHub requires](https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning) | `region.startLine` and `partialFingerprints` were missing; both are written since 5.0 |
| — | The alerts on github.com | **Not looked at yet.** It takes an upload, which adds six alerts to a repository |

A page has no source file, so an alert's place is `audit/<scenario>/<persona>`,
line 1, and GitHub shows no code for it. The fingerprint is made of the rule,
that place and the description: the same finding in the next run is the same
alert, not a new one. A description a model wrote can differ from run to run,
and is then a new alert.

## Look at it

Use a public repository of your own, since private ones need GitHub's paid code
security.

1. Copy `fixture-sarif.json` into it, with this workflow, and start it from the
   Actions page:

   ```yaml
   name: Upload the SARIF example
   on: workflow_dispatch
   jobs:
     upload:
       runs-on: ubuntu-latest
       permissions:
         contents: read
         security-events: write
       steps:
         - uses: actions/checkout@v6
         - uses: github/codeql-action/upload-sarif@v4
           with:
             sarif_file: fixture-sarif.json
             category: pixelcheck-example
   ```

2. Open Security, then Code scanning. There are 6 alerts under 5 rules, two of
   them under `wcag/4-1-2`.
3. Open one. Its title is the criterion, such as "WCAG 1.4.3 Contrast (Minimum)
   (Level AA)", and its help is text with a link to the W3C page, not raw
   Markdown.
4. Start the workflow again. There are still 6 alerts.

Look again when `renderSarif` or `buildRule` in `src/core/ci-reporters.ts`
changes.

## See also

- [ADR-019](../decisions/ADR-019-ci-friendly-output-formats.md) on the CI formats
- [ADR-024](../decisions/ADR-024-wcag-clause-grouping.md) on the WCAG rules
- [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/sarif-v2.1.0-os.html)
