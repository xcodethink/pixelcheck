# How GitHub shows the diff comment

`pixelcheck diff <runA> <runB> --format markdown` writes a comment for a pull
request. `tests/reporter-diff.test.ts` checks the Markdown; this page is about
what GitHub makes of it, which no test of ours can see.

[fixture-diff.md](fixture-diff.md) is an example of the comment.
`npx tsx scripts/gen-diff-fixture.ts` writes it again, and a test fails when it
is not what `pixelcheck diff` writes today.

## Look at it

```bash
jq -Rs '{text: ., mode: "gfm", context: "OWNER/REPO"}' docs/integration/fixture-diff.md \
  | gh api markdown --input - > diff.html
```

GitHub's own renderer answers with the HTML of a comment, and nothing is posted.
To see it in GitHub's design, open fixture-diff.md on github.com, or post it to
a pull request of your own with `gh pr comment <number> --body-file`.

- Two tables, with the numbers aligned to the right.
- Better is `[OK]` and worse is `[WARN]`, whichever way the arrow points: fewer
  issues is `▼ -2 [OK]`, a higher cost is `▲ +$0.060 [WARN]`.
- "New issues (1)" and "Resolved issues (3)" as headings, each with its list.
- No `|`, `**` or `###` left in the text.

Look again when `renderDiffMarkdown` in `src/core/reporter-diff.ts` changes.

| Date | What was looked at | Result |
|---|---|---|
| 2026-12-27 | GitHub's renderer (`gh api markdown`) | As above: 2 tables with 13 rows, 4 headings, 4 list entries, no Markdown left over |

Not tried: GitLab and Bitbucket, and the action below in a real workflow.

## In a workflow

Audit what is live and what the pull request changes, and compare the two. The
name of a run's folder ends with its tag.

```yaml
name: Audit on pull request
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - run: npm install -g pixelcheck && npx playwright install-deps chromium
      # A run with failed checks exits with 1; the comparison is what counts here.
      - run: pixelcheck run --project .audit --tag live || true
        env:
          SITE_URL: https://www.example.com
      - run: pixelcheck run --project .audit --tag pr || true
        env:
          SITE_URL: ${{ vars.PREVIEW_URL }}
      - run: pixelcheck diff reports/*_live reports/*_pr --format markdown --output diff.md
      - uses: marocchino/sticky-pull-request-comment@v4
        with:
          header: pixelcheck-diff
          path: diff.md
```

The scenarios open `${env.SITE_URL}`. Keep `header` the same, or each run
posts a new comment. Scenarios with steps in words or visual checks also need
`ANTHROPIC_API_KEY`, and steps in words `pixelcheck install agent`.

The three `pixelcheck` commands were tried on 2026-12-27 with a scenario that
needs no key.

## See also

- [ADR-022](../decisions/ADR-022-pr-diff-report.md) on the design of the comment
- [CI integration](../ci-integration.md)
