# Running tests

`pixelcheck test` runs the Playwright tests of the project you are in. It needs no API key and sends nothing anywhere.

Playwright does the work: running tests at the same time, retries, traces, image comparison and the HTML report. PixelCheck chooses the copy of Playwright, limits the time of the run, ends everything the run started, and reads the results from the file Playwright writes.

## The first test

```bash
pixelcheck test --init
pixelcheck test
```

`--init` writes `playwright.config.ts` and an example, `tests/e2e/example.spec.ts`. It changes no file that exists: a project with a Playwright configuration is left as it is, and a folder that already holds tests gets no example.

For type checking in your editor, add the types with `npm install -D @playwright/test`. PixelCheck then runs your tests with that copy.

## Which Playwright runs

1. The project's own `@playwright/test`, or its `playwright` package, found in `node_modules` in the project or in a folder above it.
2. Without one, the Playwright that PixelCheck itself uses. `import { test, expect } from "@playwright/test"` works in your tests all the same, and your own `tsconfig.json` path aliases keep working.

The last lines of a run say which copy ran and its version. If its browser is missing, they say which command installs it.

## Which tests run

With a `playwright.config.*` in the project, that configuration decides. PixelCheck replaces only its reporters and the folder for traces and screenshots, and starts from the project's folder.

Without one, tests are looked for in the first of these folders that exists: `tests/e2e`, `e2e`, `tests`. Half of the processor's cores are used, at most four tests at a time, and the trace and a screenshot of each failed test are kept.

| Option | What it does |
|---|---|
| `tests/e2e/login.spec.ts` | Only this file, or the files in this folder. `:12` after a file runs the test on that line. The name is an exact path from the project's folder, not a pattern, and must be in the project. |
| `--grep <pattern>` | Only tests whose title matches this regular expression. |
| `--workers <n>` | How many tests run at the same time, 1 to 64. |
| `--retries <n>` | Run a failed test again, up to 10 times. |
| `--time-limit <minutes>` | Stop the whole run after this long. 10 by default, at most 30. |
| `--update-baselines` | Accept what the pages look like now as the new baseline images. |

One run at a time is allowed in a project, because two would share its web server, its test data and its baseline images.

## Results

| Exit code | Meaning |
|---|---|
| 0 | All tests passed. Tests that passed only when run again are counted as flaky. |
| 1 | A test failed. |
| 2 | The tests could not be run: none was found, all were skipped, the configuration has an error, the browser is missing, or the time limit was reached. |
| 130 | The run was interrupted. |

A run whose results file is missing or incomplete ends with 2, whatever Playwright printed.

Each run has a folder of its own, `reports/tests/<time>/`:

| File | What it is |
|---|---|
| `report/index.html` | Playwright's HTML report. |
| `results.json` | Playwright's results, which the numbers come from. |
| `test-results/` | Traces, screenshots and image differences of failed tests. |

`reports/tests/` has a `.gitignore`, so none of this is committed. Traces and reports hold what the tests did, including anything they typed into a page: look at them before you share them. PixelCheck does not delete old runs.

## Baseline images

`await expect(page).toHaveScreenshot()` compares the page with an image that was accepted earlier. The first run has none: it writes the image and counts the test as failed, and a note says so. Look at the image, commit it, and the next run compares with it.

After a change you intended, run `pixelcheck test --update-baselines` and look at the new images before you commit them. Images differ between operating systems, so Playwright keeps one per system.

These images belong to your tests. The folder `baselines/`, which audits use, is separate.

## Fewer assertions than last time

PixelCheck counts the assertions (`expect(...)`) and the `skip` and `fixme` marks written in the test files of a run. When the same files have fewer assertions, or more tests left out, than in the run before, a note says so. It is a reminder, not a check: it reads the code and does not know why it changed.

## Letting an AI agent run them

The MCP tool `run_tests` runs the same tests with the same rules, in the folder the MCP server was started in. It takes `files`, `grep`, `workers`, `retries` and `timeout_ms`, and it has no way to update baseline images. Its reply has at most ten failures and 6,000 characters; what Playwright said is marked as text that may come from a page, and passwords, tokens and card numbers from the environment and the project's `.env` files are taken out.

An agent that is asked to make tests pass can also make them check less. The tool's description tells it not to, and its reply has the number of assertions and a note when there are fewer. Neither can stop an agent that edits the test files itself, so read the changes to your tests.

## Saving what an agent did as a test

The MCP tool `act` writes its steps to a test file when it gets `save_test`: see [the README](../README.md#save-test). The test repeats the steps with Playwright's own calls and ends with two checks, the last page's address and its main heading.

- Numbers that a server makes up, such as an order's, are left open in both checks, because the next run gets another. A number you gave is not.
- Files to upload are named from the project's folder, which is where `pixelcheck test` starts. Start your own Playwright there too.
- Set the variables the reply lists, in the shell or in the project's `.env`, which `pixelcheck test` reads. With your own Playwright, load them yourself.
- The test is yours from then on. PixelCheck writes the file once and does not change it later.

## What a test may do

The test files are your own code. They run with your user's rights, like any script in the project: they can read files, start processes and reach any address, and the network guard of the MCP tools does not apply to them. Read tests you did not write before you run them.

The test process gets your environment and the variables of the project's `.env`, without the ones that belong to PixelCheck itself: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ADMIN_COOKIE`, `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. A test that needs one of these values needs it under another name.

When a run is interrupted or reaches its time limit, its browsers, its workers and the web server it started are ended. If PixelCheck itself is killed, the run notices within a second or so and ends too.
