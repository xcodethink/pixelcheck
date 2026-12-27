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
| `tests/e2e/login.spec.ts` | Only this file, or the files in this folder. `:12` after a file runs the test that line is in, so the line of a failure can be used as it is. The name is an exact path from the project's folder, not a pattern, and must be in the project. |
| `--grep <pattern>` | Only tests whose title matches this regular expression. |
| `--browser <name>` | Run in `chromium`, `firefox` or `webkit`: see [below](#which-browser). |
| `--workers <n>` | How many tests run at the same time, 1 to 64. |
| `--retries <n>` | Run a failed test again, up to 10 times. |
| `--time-limit <minutes>` | Stop the whole run after this long. 10 by default, at most 30. |
| `--update-baselines` | Accept what the pages look like now as the new baseline images. |

One run at a time is allowed in a project, because two would share its web server, its test data and its baseline images.

## Which browser

Tests run in Chromium unless the configuration or `--browser` says otherwise. `pixelcheck install firefox` and `pixelcheck install webkit` install the others, once. WebKit is the engine of Safari, but not the same as Safari on a real iPhone. A run never downloads a browser: when it is missing, the run ends at once, with exit code 2 and the command to install it. For a project with its own Playwright that is `npx playwright install firefox`, because each version of Playwright needs a build of its own.

The project's configuration decides how its tests run, and that holds for browsers too:

- **It lists `projects`**: `--browser firefox` runs those that use Firefox, with their settings and the projects they depend on. When none does, nothing runs, and the message lists what there is.
- **It has no `projects`**: `--browser` takes the place of a `browserName` in it. The other settings stay, so one that only Chromium knows, such as `channel`, makes the tests fail.

The results name the browser unless it is Chromium. Images differ between browsers, so tests with `--browser firefox` have [baseline images](#baseline-images) of their own.

Firefox and WebKit get an empty home folder for each start, so your own settings of them have no part in a test. Your tests and the web server keep your home folder, and so does a browser that the project gives a `HOME` itself.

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

The MCP tool `run_tests` runs the same tests with the same rules, in the folder the MCP server was started in. It takes `files`, `grep`, `browser`, `workers`, `retries` and `timeout_ms`, and it has no way to update baseline images. Its reply has at most ten failures and 6,000 characters; what Playwright said is marked as text that may come from a page, and passwords, tokens and card numbers from the environment and the project's `.env` files are taken out.

A run that takes longer than 45 seconds replies with a `job_id` and goes on. The tool `job_status` then says how many tests have finished and which failed, and has the reply at the end; `job_cancel` stops the run. The tests stop when the MCP server ends. See [the README](../README.md#long-calls-job_status-and-job_cancel).

An agent that is asked to make tests pass can also make them check less. The tool's description tells it not to, and its reply has the number of assertions and a note when there are fewer. Neither can stop an agent that edits the test files itself, so read the changes to your tests.

## Recording a test

```bash
pixelcheck install --headed      # once: the browser with a window
pixelcheck record https://shop.example/login --output tests/e2e/login.spec.ts
```

Playwright's recorder opens. Use the site as a visitor would, and close the browser window when you are done: that saves the test. Ctrl+C stops without saving. The recorder's toolbar can also record checks, such as that a text is visible. Without one, the test only shows that the steps can be done, and the command says so.

- **What you typed is not in the file.** Each value becomes a variable named after its field, such as `TEST_EMAIL`, and the command lists them with what to set. That includes what you chose in a list, and the files you uploaded, whose variables take the files' paths. Where a value also stands in an address, a link or a check, the variable is used there too.
- `--keep-values` keeps what you typed into a field whose English name says it is an ordinary one: an email address, a name, a city, a search. Passwords, codes, card numbers and tokens still become variables. So does what you typed into a field whose name does not tell, because the recorder does not say what kind of field it was.
- Playwright's own window shows the code as it is recorded, with what you type. Only the saved file is without it. The recorder's file is a temporary one that only your user can read, and it is deleted at the end.
- When the recorder wrote something PixelCheck does not know, or a secret would be left where no variable can go, nothing is saved.
- The recording does not say how you answered a dialog, so the test dismisses it. Change that line if you accepted it.
- The file has to be in the project and end in `.spec.ts` or `.test.ts`. One that is there is only replaced with `--overwrite`.
- The window is an ordinary browser. PixelCheck's network guard does not check where it goes, so the pages you open there can reach your computer and your private network.

The exit code is 0 when the test was saved, 1 when a recording was not saved, 2 when nothing was recorded and 130 when you stopped it.

## Saving what an agent did as a test

The MCP tool `act` writes its steps to a test file when it gets `save_test`: see [the README](../README.md#save-test). The test repeats the steps with Playwright's own calls and ends with two checks, the last page's address and its main heading.

- Numbers that a server makes up, such as an order's, are left open in both checks, because the next run gets another. A number you gave is not.
- Files to upload are named from the project's folder, which is where `pixelcheck test` starts. Start your own Playwright there too.
- Set the variables the reply lists, in the shell or in the project's `.env`, which `pixelcheck test` reads. With your own Playwright, load them yourself.
- The test is yours from then on. PixelCheck writes the file once and does not change it later.

## What a test may do

The test files are your own code. They run with your user's rights, like any script in the project: they can read files, start processes and reach any address, and the network guard of the MCP tools does not apply to them, in any browser. Read tests you did not write before you run them.

The test process gets your environment and the variables of the project's `.env`, without the ones that belong to PixelCheck itself: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ADMIN_COOKIE`, `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. A test that needs one of these values needs it under another name.

When a run is interrupted or reaches its time limit, its browsers, its workers and the web server it started are ended, and the browsers' temporary folders are deleted. If PixelCheck itself is killed, the run notices within a second or so and ends too.
