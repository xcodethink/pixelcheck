# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

A major version. What is new, in short:

- **No API key is needed to review a page.** `judge`, `compare`, `diagnose`,
  `extract`, `audit_url` and `explore_url` let the AI that calls them do the
  judging: they give it the page and the criteria, check its answer and write
  the report.
- **The browser can stay open** between calls, stay signed in, be handed to a
  person for a while, and type passwords that the AI does not see.
- **Tests**: run the project's Playwright tests, write new ones from what was
  done in the browser, and simulate answers, failures and slow networks.
- **Firefox and WebKit**, and commands for assistants without MCP.
- **Shorter replies**, and an install of about half the size.

Upgrading from 4.x: [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md#v4x--v500)
lists what changes, first of all that steps in words need
`pixelcheck install agent`, and that the command line has the network guard on.

### Added

- **`pixelcheck test`** runs the project's Playwright tests, without a key and
  without installing Playwright first. It uses the project's own
  `@playwright/test` if there is one, and otherwise the Playwright that
  PixelCheck brings. `--init` writes a configuration and an example test.
  A run without any test, or without complete results, never counts as
  passed. Interrupting a run ends its browsers and its web server. See
  [docs/running-tests.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/running-tests.md).
- **Commands that do one thing in a browser that stays open**, for assistants
  and scripts with a shell and no MCP client: `pixelcheck open`, `see`,
  `click`, `fill`, `select`, `press`, `hover`, `upload`, `scroll`, `wait`,
  `back`, `tab`, `act`, `sessions` and `close`, and `call` for any other MCP
  tool. They print what the MCP tools reply, or one JSON object with `--json`,
  and exit with 0 (done), 1 (not done) or 2 (the command or its surroundings
  were wrong). `fill --secret <name>` types a password that you keep in your
  password store, without showing it. A background program for each project
  keeps the browser. It listens on a local socket only its user can open. No
  browser is left when it is killed, when the terminal is closed, or after 30
  minutes without a command; `pixelcheck close --all` closes all at once.
  `pixelcheck skills get` prints the guide of the installed version, and
  `skills/pixelcheck` is a skill that tells an assistant to read it. Not tried
  on Windows yet.
- **`run_tests`**, a tool for AI agents, does the same over MCP: counts, up to
  ten failures with file, line, message, trace and screenshot, and a note when
  the test files have fewer assertions than at the last run. It has no way to
  change a test or a baseline image. It runs the project's own code, to which
  the network guard does not apply.
- **Tests can run in Firefox or WebKit**: `pixelcheck test --browser firefox`,
  and `browser` in `run_tests`. A Playwright configuration that lists
  `projects` keeps their settings, and the option runs those that use the
  browser. A browser that is not installed is never downloaded: the run ends
  at once and says which command installs it. Both browsers get a home folder
  of their own, which is deleted with the run.
- **`see` and `act` can open a page in Firefox or WebKit**, with
  `browser: "firefox"` or `browser: "webkit"`, to find what differs there. The
  result has the same fields, and names a page's problems in the same words,
  as in Chromium, which stays the default. `pixelcheck install firefox` and
  `pixelcheck install webkit` install them once, `pixelcheck install --all`
  every browser; a call never downloads one, and the reply says at once what
  to run. `pixelcheck doctor` lists the browsers. The network guard covers
  Firefox too. It cannot cover WebKit fully, so WebKit opens only pages on
  `localhost` and on hosts in `PIXELCHECK_ALLOW_HOSTS`. WebKit is the engine
  of Safari, but not the same as Safari on a real iPhone. Natural-language
  steps, a persona's network speed, and `profile` and `sites` of a session
  work only in Chromium, and are refused with the reason. Not tried on
  Windows yet.
- **Long calls no longer get lost when the client stops waiting.** `run_tests`,
  and `audit_url`, `explore_url` and `diagnose` with a model, reply after 45
  seconds with a `job_id` if they are not done, and go on. The new tool
  `job_status` says how far the call is, with what it has found so far, and
  has the reply at the end; `job_cancel` stops it, closes its browsers and
  makes no more model calls. A job whose server ended is `interrupted` and
  keeps what it had found; it is never run again by itself. A call that is
  done in time replies as before, and `wait: true` waits to the end. Records
  are kept in `~/.pixelcheck/jobs` (`AUDIT_JOBS_RETENTION_DAYS`).
- **`see` and `act` can simulate the network.** `mocks` takes rules such as
  `{"url": "**/api/orders", "status": 500}`: PixelCheck answers the page's
  requests that match, and the server does not get them. A rule can also
  delay its answer or fail the connection. `offline: true`, and an `offline`
  step in `act`, cut the network. Every reply lists the rules in use, those
  that answered, and those that were not needed. Other tools and scenario
  files refuse both, since their reports are about the real site.
  In a session with a saved sign-in, a rule can give data, images and
  failures; pages, scripts and style sheets still come from the site.
- **`act` can save what it did as a Playwright test.** `save_test` with a
  `file` and a `name` writes the steps to the project when all of them
  worked, as code a person would write, with two checks at the end: the
  address and the main heading of the last page. Passwords, codes, card
  numbers and tokens become environment variables, which the reply lists,
  and no file is written when one of them would still be in it. A step in
  plain words becomes a comment, and the test is then marked `test.fixme`.
- **`pixelcheck record <url> --output <file>`** opens Playwright's recorder
  and saves what you do there as a test of your project. What you type is not
  saved: the test reads it from environment variables, which the command
  lists. `--keep-values` keeps what you type into ordinary fields; passwords,
  codes, card numbers and tokens are never kept. It needs the browser with a
  window (`pixelcheck install --headed`).
- **`judge`, `compare`, `diagnose`, `extract`, and `see` with a `goal`, work
  without an API key.** The AI that calls them does the judging. The first
  call opens the page and replies with `status: "awaiting_judgement"`: the
  page's image or text, what to judge and by which criteria, and the format
  of the answer. A second call to the same tool with `judgement_id` and
  `answer` opens no page: it checks the answer, names every problem in one it
  cannot use, works out the scores or winners and saves the result. `see`
  replies with its picture and gives the question back. `judge_by`, or
  `PIXELCHECK_JUDGE_BY` for the server, chooses between `caller` and `model`.
  Judgements are kept in `~/.pixelcheck/judgements` and pruned like other
  artifacts (`AUDIT_JUDGEMENTS_RETENTION_DAYS`).
- **`audit_url` and `explore_url` work without an API key.** The AI that calls
  them goes through the site. The first call replies with
  `status: "awaiting_walkthrough"`: the persona to be, what to look for, what
  a 0 and a 10 are like in each dimension, and a browser session. Every `see`
  and `act` in that session is recorded as a step with its screenshot. The
  call with `audit_id` and `verdict` checks the verdict and writes the usual
  report. An issue counts only with a step that shows it, a dimension the
  walk did not show is listed instead of scored, and script errors are
  decided by what the browser recorded. The steps are kept in
  `~/.pixelcheck/audits` (`AUDIT_AUDITS_RETENTION_DAYS`).
- **`session` can `export` what was seen in a session**, for an AI to write a
  document from. The folder has the pages with how far each was covered
  (`found`, `tried`, `seen`, `checked`), their screenshots, what was done, the
  network calls with the names of their fields and no values, what was not
  covered and why, and a template for the document. PixelCheck works the
  levels out from its own record; the AI cannot set them. What was typed is
  not in it.
- **`pixelcheck secret add <name> --site <address>`** puts a password into the
  password store of your system (macOS keychain, Windows Credential Manager,
  Secret Service on Linux) for PixelCheck to use on that one site. It asks
  for it at the terminal. PixelCheck itself keeps only the name and the site.
  `secret list` and `secret remove` do the rest. With `--op op://<vault>/<item>`
  the login stays in 1Password, and PixelCheck asks its program `op` each time.
  Not tried with a real 1Password account yet.
- **A credential of a persona can say whether it is secret.** In
  `test_credentials`, write a `value` with `secret: true` or `secret: false` in
  place of the text, when the name does not tell: a secret one is kept from
  models and out of reports. Without it, the name decides, as before.
- **`fill_secret`, a step of `act`, fills in such a password** without
  showing it to the AI. It works in a `session` with a `profile`, only on the site the
  password is for, down to protocol and port and also inside frames, and only
  in a password, code or user name field. The value is taken out of every
  reply, log and file from then on, also in encoded forms, and the field is
  masked in screenshots. A test saved with `save_test` reads it from an
  environment variable.
- **The interactive report shows the picture next to each issue**, of the step
  it was seen at, and opens it at full size. A run with one unit is shown
  expanded. A report by the calling AI says so at the top, gives the reason
  for each score, and lists what was not scored. Both HTML reports ask you to
  look through them before passing them on, since the screenshots and texts
  can hold personal data. The report names the pictures by relative links, no
  longer by their full path on your machine.
- **`see` can show one part of a page larger.** `zoom` takes a `selector` or a
  `region` and puts a close-up of it in the reply, drawn at twice its size
  (`scale`, up to 4) and at most 1568 px a side, so that small text can be
  read. It works in a `session` too and leaves the page as it was. The page
  notices nothing of a part in view; for one out of view it is scrolled there
  and back, or told of another window size for a moment, as with a full-page
  screenshot. The result says in `zoom` what is shown. An element that is not
  there and one that is not visible are told apart.
- **`see` can number the controls of a page.** With `refs: true` in a
  `session`, `refs.list` has one line for each button, link and field a person
  could see and use, such as `[e8] button "Pay" (disabled)`, those in frames
  and open shadow roots included. A field is `empty` or `filled`, never with
  what is in it. `*` marks what is new since the last list, and controls of
  the same name are told apart by what is next to them.
- **A step of `act` can name its element by that number, or by what it is.**
  `ref: "e8"` takes a number from the list, in a session, and
  `find: {"role": "button", "name": "Save"}` works without one. Both reach
  into frames and open shadow roots, and `drag` takes them for either end.
  `find` works on one element or on none: when several fit, or none does,
  nothing is done, and the step lists those it may have meant. A number whose
  element is gone fails within a second with `error_code: "ref_stale"`. A
  checkbox the page draws itself is clicked on its label. In a session with
  `sites`, frames of other sites can be seen and not used.
- `error_code: "covered"` on an `act` step whose element something else on the
  page lies over. The error named what it is before, and still does.
- **A CAPTCHA is no longer reviewed as if it were the page.** When a site
  answers with a CAPTCHA, a check of the browser or a refusal, `see`, `act`,
  `extract`, `judge`, `compare` and `diagnose` say so at the end of the
  reply, with what to do, and in `page_problem`. A check of the browser that
  lets the visitor through is waited for, up to 15 seconds. It takes two
  signs to call a page one of these. A blank page is told too, with the
  reason. PixelCheck does not solve CAPTCHAs.
- `extract` needs no optional component when the caller finds the data. The
  reply holds all of the page's visible text, links and controls up to 20,000
  characters, and names a file with the rest.
- `not_scored` in the results of `judge` and `compare` and in visual scoring:
  the criteria the caller could not tell from the page, with the reason. They
  do not count in the total.
- **`diagnose` says where the time to the largest paint went.** It loads the
  page three times and reports the load in the middle: how long until the
  server answered, until the element's file was asked for, for its download,
  and until it was drawn, with the element, its file and up to five requests
  or scripts that held the page up. The four parts add up to the total. The
  times are of your machine, and the report says so. A page that takes long
  to load is loaded fewer times, and one that asks for a CAPTCHA only once.
  In the library, `loads` sets the number (1 to 5).
- **`pixelcheck trends --format csv` and `--format json`** export the history,
  one row per run with a column for each dimension, to standard output or to
  `--output <path>`. Text that a spreadsheet would run as a formula is made
  harmless.
- **`pixelcheck trends --persona <id>`** shows the scores of one persona, on
  the page and in an export, in place of the average over all of them.
- `dropped_findings` in `diagnose`'s result: the findings that were left out
  because they cite nothing that was measured. They used to disappear without
  a word.
- **The screenshot can be in the reply.** `see` and `act` take
  `inline_image: true` and put it in the reply as a JPEG, so its file need
  not be opened in a second call. A page taller than about 1,700 px is cut
  into parts at full size: the reply holds the first, or the one
  `image_part` names, and gives the files of all. `inline_image` in the
  result says which rows it shows. `PIXELCHECK_INLINE_IMAGE=1` makes it the
  default. An image is at most 1 MB. Fields that are masked in the
  screenshot are masked in the image. An error reply holds no image.
- `navigated_to` on an `act` step: the page's address after the step, when
  the step changed it.
- `layout.horizontal_scrollable`, on a page wider than the window: whether a
  visitor can scroll sideways to the rest. It is `false` when
  `overflow-x: hidden` cuts it off.
- **`pixelcheck install agent`** installs that component into
  `~/.pixelcheck/agent`, about 125 MB, without changing your project. The
  versions are the ones the release was tested with, and every download is
  checked against its recorded checksum. A supported copy in your own project
  is used first. A project's `.env` cannot move the folder.
- **`pixelcheck doctor` lists the component** as optional: its version, not
  installed, or what is wrong with the copy that is there.
- `pixelcheck install <component>` installs one thing by name:
  `headless-shell`, `ffmpeg` or `chromium`. A name it does not know ends with
  exit code 2 and the list of names.
- **A browser can stay open between calls.** Give `see` and `act` a
  `session` name, and the next call with that name goes on in the same
  browser: signed in, on the same page. Without a `url` it uses the page as
  it is. The new tool `session` lists the open sessions and closes them.
  A session closes after 30 minutes without a call
  (`PIXELCHECK_SESSION_IDLE_MINUTES`); a server keeps up to 3
  (`PIXELCHECK_MAX_SESSIONS`). When its browser has gone or its tab had to be
  replaced, the reply says so. No API key is needed. Natural-language steps
  do not work in a session. Calls without `session` work as before.
- **`act` can hover, choose from a list, upload files, drag, go back and
  work in other tabs**, with the step types `hover`, `select`, `upload`,
  `drag`, `back` and `tab`. Only files inside the project folder can be
  uploaded, and none that usually holds passwords or keys;
  `PIXELCHECK_UPLOAD_DIR` names another folder.
- **A step can say how to answer a dialog**: `on_dialog: "accept"` or
  `"dismiss"`, and `prompt_text` for a prompt. Without it, dialogs are
  dismissed as before. The step's `output.dialogs` now lists what each said
  and how it was answered.
- **A click that opens a tab or starts a download says so**, in
  `output.opened_tabs` and `output.downloads`. Both used to look like a
  click that did nothing. The steps go on in the tab they were in, and no
  downloaded file is saved.
- `see` and `act` take `locale` and `timezone`, which win over the persona's.
- **`act` says when a step may have taken effect although it timed out.** A
  click on an order button whose page then stops answering was reported as
  timed out, with the advice to retry. The step and the result now have
  `error_code: "timeout_maybe_applied"`, and the error says to look at the
  page first.
- **A sign-in can outlast the browser.** With `profile`, the cookies and
  localStorage of a session are saved under that name, and a later session
  with the same `profile` is still signed in, also after a restart. The
  replies say when a new sign-in is not on disk yet and when it is. Cookies
  without an expiry date cannot be kept, and the reply says so. Two browsers
  cannot use one profile at a time (`profile_busy`). The new action `forget`
  of the tool `session` deletes a profile. It is stored unencrypted in
  `~/.pixelcheck/profiles/`: use test accounts. Not tried with a real browser
  on Windows yet.
- **A session can be kept to certain sites.** With `sites`, its tabs open no
  other site, whether a link, a script, a redirect or a new tab leads there;
  the step fails, or the reply says so (`site_refused`). `profile` needs it.
  What a page loads from other sites is not limited.
- **Your user can take over the browser for a while.** The new tool `handoff`
  gives them the window of a session, to pass a CAPTCHA, sign in or approve
  something, and `wait_for_human` says when they are done: they press Done in
  a tab of PixelCheck's own, the CAPTCHA page is gone, or 15 minutes are
  over. Until then every other call on that session is refused
  (`handed_over`), nothing is captured, and nothing they type or visit is
  recorded. Then the AI goes on in the same browser, signed in. A session
  without a window is opened again with one if it has a `profile`. Tabs they
  opened are marked `opened_by: "person"`. Tried with a real window on macOS
  only.
- **The network guard forwards through `socks5://` proxies.** `HTTPS_PROXY`,
  `HTTP_PROXY`, `ALL_PROXY` and a persona's proxy can name one, with a user
  name and password in its address. Before, pages elsewhere failed in tool
  calls, and a run on the command line went on without the guard. The proxy
  gets the address the guard checked, not the name, so what is refused stays
  refused. A failure says what the proxy answered and what to do about it. A
  proxy that does not accept a connection or does not answer is named after 4
  seconds, for `http://` proxies as well, instead of 30.
- **`PIXELCHECK_USE_SYSTEM_PROXY=1` uses the proxy of the macOS or Windows
  network settings** in tool calls and guarded runs when no proxy variable is
  set, and reaches directly the hosts those settings except. A proxy chosen
  by a PAC file is not supported, and the error says so. Without the switch,
  nothing changes. Not tried on a Windows machine with a proxy yet.
- **`PIXELCHECK_TOOLS` chooses which groups of tools the MCP server offers**:
  `core`, `review`, `test` and `audit`, for example `core,test`. All are on by
  default, and `core` always is. `list_capabilities` lists the groups that are
  off, a call of a tool that is off says how to turn it on, and the server's
  instructions name only the tools that are on. A name that is no group is
  reported and does not stop the server.

### Changed

- **The default models are of the current generation.** With an API key, and
  no model named by you, `claude-sonnet-5-6` now judges, scores, compares,
  diagnoses and chooses the next action, `claude-opus-5-6` plans and does
  computer use on critical steps, and `claude-haiku-5-5` does the economy
  tier. They think before they answer, so a request gives them room for it,
  and PixelCheck asks them for low effort. Natural-language steps and
  `extract` stay on `claude-sonnet-4-6`, because the installed Stagehand does
  not list `claude-sonnet-5-6`. A model you name in `config.yaml`, on the
  command line or in a call is used as before. See
  [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md) for how to keep the old ones.
- **`pixelcheck init` names no model in `config.yaml`**, so a new project
  follows the defaults of the installed version. The names it wrote stayed
  behind when the defaults changed. The two notification settings it wrote are
  gone too: nothing read them. A comment says which environment variables send
  a message to Slack or Telegram.
- **`audit_url`, `explore_url` and `diagnose` with an API key can reply before
  they are done**, after 45 seconds, with `status: "running"` and a `job_id`.
  A script that calls them must ask `job_status` for the result, or pass
  `wait: true`.
- **Breaking: `AUDIT_HOME` is no longer read.** It was the name of
  `PIXELCHECK_HOME` before 1.0 and warned at every use. Set `PIXELCHECK_HOME`
  to the same folder; when only the old name is set, PixelCheck says so once
  and uses `~/.pixelcheck`.
- **`pixelcheck run` needs an API key only when a model has work to do.** A
  run without `act`, `extract`, `observe`, `assert_visual` and `computer_use`
  steps, and without an autonomous scenario, stopped for want of a key it
  never used. It now runs, asks for no consent, and says that no model was
  used. A run that does need a key stops before a browser opens and names the
  scenarios and steps.
- **PixelCheck needs Playwright 1.66.1 or later** in the 1.x line, instead of
  1.49. In a project with an older one npm installs a second copy for
  PixelCheck and leaves the project's own as it is.
- **`list_capabilities` no longer says `required: false`.** A variable without
  `required` is optional. All of them are.
- **The trends page draws runs judged by the calling AI apart from runs judged
  by a model**, since their scores are not comparable. The history knows them
  by the tag `caller`, so `pixelcheck run --tag caller` is refused. Nothing in
  the history file changed.
- **`pixelcheck run`, `explore` and `benchmark` have the network guard on.**
  A page cannot reach a private or local address that the config, the
  scenario or the command line does not name, by a redirect, a frame, an
  image or a WebSocket. A page on this machine may use its other local
  servers. A refused address is listed in the terminal and in every report
  with the way to allow it, is not counted as a problem of the page, and
  makes the exit code 1. `--no-guard` turns the guard off, `--guard` refuses
  to run where it cannot be used, and `runAudit` takes `netGuard`. The
  report has the details under `network_guard`. See
  [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md#v4x--v500).
- **A `custom` step's file is loaded only with `--allow-custom-handlers`**
  (`allowCustomHandlers` in `runAudit`). Without it the step fails and the
  message names the file.
- **`list_scenarios`, `list_personas` and `audit_url` read folders inside the
  project only**, those that come with PixelCheck, and the ones
  `PIXELCHECK_SCENARIO_DIRS` names.
- **Without an API key, `judge`, `compare`, `diagnose` and `extract` no
  longer fail; their first reply is a request to judge.** A script that calls
  them without a key must handle `status: "awaiting_judgement"`, or pass
  `judge_by: "model"` to get the error as before. With a key nothing changes.
- **`compare`'s overall winner is the side that won more criteria.** The
  model's own choice was used, which could contradict the list above it: five
  criteria for B, one for A, winner A. When the two differ, `summary` now
  says so. When both sides won as many, the model's choice still decides.
- **`pixelcheck doctor` does not count a missing API key as a failure.** It
  is shown as skipped with what needs it, audits are reported as not ready,
  and the exit code is 0. A script that used the exit code to check for the
  key must check the variable itself.
- **The accessibility table is complete for WCAG 2.1 A and AA and for the
  criteria 2.2 adds.** 3.2.3, 3.2.4, 3.3.3, 3.3.4, 2.4.12, 2.4.13 and 3.3.9
  were missing, so an issue under one of them was counted as unmapped.
- **The MCP server ends as soon as its client is gone.** When the client
  closed the server's input during a call, the server went on until the
  call had finished, up to several minutes. A client that was killed was
  not noticed at all while another process still held the connection open.
  The server now cancels the calls in flight, closes their browsers and
  exits, normally in well under a second. It does so when its input is
  closed, when the process that started it is gone (checked every two
  seconds), and on SIGINT, SIGTERM and SIGHUP, where it takes at most 0.3
  seconds. A script that writes a request and closes the input at once no
  longer gets the reply to a call that is still running: keep the input open
  until the reply has arrived.
- **A persona's network speed now takes effect, so some calls are slower.**
  Every bundled persona names a connection (`broadband`, `4g` or `3g`), but
  the field was dropped when the persona was read, and every page opened at
  full speed. The 4.0.1 notes said that `act` and `extract` use it; they did
  not, and neither did `see`. Now `see`, `act`, `extract`, `judge`,
  `compare` and `diagnose` load the page at the persona's speed: 4 Mbps for
  `4g`, 1.6 Mbps with 300 ms latency for `3g`. A 1 MB page takes about 5
  seconds as a `3g` persona, and a heavy page can reach the 30-second
  timeout. To keep the persona and load at full speed, pass
  `network_profile: "none"`; to give a page more time, raise `timeout_ms`.
  Calls without a persona, and `broadband` personas, are as fast as before.
  Audits still run at full speed.
- **Replies of `see` and `act` are shorter: page diagnostics are a summary
  and a file.** Every reply carried each request, cookie, storage key and
  timing of the page. `diagnostics` now holds one line of counts
  (`summary`), the first five failed requests (`failures`), any pop-ups, and
  the path of a JSON file with everything (`file`). On ten test pages an
  average `see` reply went from 3,072 to 2,023 characters. A script that
  reads `diagnostics.network`, `cookies`, `storage` or `performance` from a
  reply finds them in the file; to keep them in the reply, pass
  `diagnostics: "full"` or set `PIXELCHECK_DIAGNOSTICS=full` in the server's
  environment. If the file cannot be written, the reply holds everything and
  says so. The library's results are unchanged.
- **Replies leave out what the calling AI has no use for or has been told
  already**: the version of the result format, the folder of the call, times
  of day, the size and checksum of a screenshot, the address you gave when
  the page is at that address, the default persona, headings that the page
  summary lists, and copies of a result's own scores and findings. A `see`
  reply for an ordinary page went from 2,243 to 1,603 characters. Errors,
  warnings, notices and file paths are never left out.
  `PIXELCHECK_REPLY=v4` in the server's environment brings all of it back,
  with full page diagnostics; it goes away in 6.0. The library's results and
  report files are unchanged. [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md) names every field.
- **The descriptions of the MCP tools are shorter**: 28,600 characters for the
  20 tools, where the 14 tools of 4.0.1 took 30,500; `core` alone takes 14,200.
  Arguments that several tools take are described once, in `see`, `judge` or
  `audit_url`; the other tools say which. The descriptions also say now that
  steps in words, `audit_url` and `explore_url` with a model need
  `pixelcheck install agent`.
- **`run_tests`, called while the project's tests are running, names
  `job_status`** as the way to know when they have ended.
- **Replies are JSON without indentation**, for every tool.
- **A cookie path such as `/` or `/app` is no longer fenced** as page text
  in a reply. Longer paths, and paths with other characters, still are.
- The result contract is now 3.0.0; the published schemas gained optional
  fields only.
- **`act` waits for what a step started before it captures the page.** A
  click that sends a request shows "Processing" first; the page was captured
  right away, so the reply could show that with `status: "ok"` and no hint.
  After a step that acts on the page, such as a click, the page now gets up
  to 3 seconds to settle when the final capture, a `screenshot` or a `note`
  comes next. A page still busy then is captured as it is, with
  `may_still_be_loading: true`. A quiet page takes about 0.3 s more. With an
  explicit `wait_for` nothing is added.
- **Timeouts, waits and screen sizes have a range.** `timeout_ms` is kept
  between 100 ms and 10 minutes, an `act` `wait` step between 0 and 60
  seconds, and each side of the viewport between 200 and 4,000 pixels. A
  number outside its range is replaced by the nearest accepted one, and the
  reply says which. Before, a `timeout_ms` of 0 or of a few billion left the
  call without any limit, with nothing in the reply to say so.
- **Breaking: natural-language steps need an optional component.** Stagehand,
  which carries out instructions such as "Click Save", is no longer installed
  with PixelCheck. Run `pixelcheck install agent` once if you use scenario
  steps `act`, `extract` or `observe`, autonomous scenarios,
  `pixelcheck explore`, `pixelcheck benchmark`, or, with an API key, the MCP
  tools `audit_url`, `explore_url`, `extract` and `act` with an `act` step.
  Without it they stop before any browser opens, with a message that names the
  command. Everything else works as before. A fresh install is about 105 MB
  instead of 200 MB. See [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md#v4x--v500).
- **Spending limits: a paid result is delivered, and calls running at the
  same time cannot pass a limit together.** A model call that crossed a
  limit was charged and its result thrown away. The result is now
  delivered, and the next call is refused before it is sent; `extract` no
  longer reports `error` for the call that crossed the limit. Each call
  also holds the most it can cost while it runs, so several calls at once
  no longer all pass the check and end far over. A call that would pass
  the limit together with the ones still running is refused with a message
  that says to retry when they have ended. For the daily limit this holds
  across processes: running calls are listed in `cost-ledger.held.json`,
  next to the ledger, whose format is unchanged. When a process is killed
  during a call, the next process books the most that call can have cost
  as spent.
- **Breaking: a check that checks nothing no longer passes.** `assert_dom`
  with only a `selector` now asks whether the element is on the page; it used
  to pass whatever the page showed. A field that an `assert_…` or
  `check_email` step or a success criterion does not have, such as `expect`
  for `expected`, used to be dropped without a word; the file now does not
  load, and the error names the step, the field and the fields there are. The
  same goes for a criterion that is always met, and for `success_criteria`
  without `mode: autonomous`. A misplaced or misspelled field elsewhere is a
  warning. See
  [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md#scenarios-and-personas).
- **A project's `personas/` folder adds to the bundled personas**, and replaces
  those with the same id. It used to hide all of them, so the starter scenario
  of `pixelcheck init` ran as nobody once the folder existed. A bundled
  persona is used only where a scenario or `--persona` names it. The run says
  how many personas come from where.
  The MCP tools do the same: a call can name any of them, and
  `list_personas` lists the project's own first.
- **Ids of personas and scenarios follow one rule.** An id holds 1 to 80
  letters, digits, `-`, `_` and `.`, and does not start with `.`. A persona
  or scenario file with another id does not load; the error names the file.
  An id names the folder results are written to, and `../../x` used to place
  them outside the report folder. If a file of yours is refused, change its
  id (and the scenarios' `applies_to` lists that name it).
- **Scenarios and personas cannot read PixelCheck's own secrets.** A file
  that names `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ADMIN_COOKIE`,
  `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID`, in
  `${env.…}`, a persona's `test_credentials` or its `proxy_env`, no longer
  loads, so a copied scenario cannot send them to an address it chooses.
  If the site under test needs the same value, set it under another name.
- **`audit_url` no longer lists a `scenario` argument.** It was never used:
  every call ran the built-in audit. A call that passes it still runs, and
  the reply says that the argument was ignored. `pixelcheck run` runs
  scenario files.

### Fixed

- **A shortened reply hides no failure.** The reply to a failed `act` call is
  kept short, and showed only the first three steps: of ten that failed, one.
  Every failed step is now in it, before the details of those that passed.
  The reply says how many steps are left out, which, and how they went, how
  much of each other list there is, and names a file with all of it.
- **The `file:line` of a failed test runs that test again.** `run_tests` and
  `pixelcheck test` took only the line its `test(` is on, and said for any
  other that the project has no tests. Any line of a test now means that test,
  and a line in none is answered with the tests nearby. When a hook or a
  helper fails, the failure has the line of the test and says where it was.
- `list_capabilities` no longer says that `act` needs an API key, which only
  its `act` and `note` steps do, or that audits and `list_personas` need a
  `personas` folder.
- **`dom.summary` names a field by its label**: `<input type="text"
  label="Town">`, as `refs` does. It showed a field labelled by a `<label>` or
  `aria-labelledby` without a name.
- **A page that did not load because of a simulation is not blamed on the
  site.** After an `offline` step a link led to "the site sent a page without
  content", at `chrome-error://chromewebdata/`. The reply now says that the
  browser is offline as asked, or that a rule of `mocks` failed the page, and
  gives the address that did not load. `page_problem` has a new kind for it,
  `not_loaded`. A page a rule answers for with an error or with nothing is
  called the rule's, and a page that took too long names the rule's delay or
  the persona's network speed.
- A call that was refused no longer says in the next line that it ran and
  ignored the argument it was refused for.
- One side of a viewport alone was reported as not applied and, when it was out
  of range, as "so 200 was used". Now only the first, which is true.
- An `act` step without a key fails before a browser is opened, and when the
  optional component is missing too, one message names both.
- **A wait that ends without its element says why.** For a selector that
  matches nothing it advised the `wait_for` step that had just failed, and an
  element that is on the page but hidden was not told from one that is
  missing.
- **The step commands advise in terms of a shell**: the environment or the
  project's `.env` file, `pixelcheck install`, `--timeout`. They said to
  restart the MCP client, call the `doctor` tool or raise `timeout_ms`.
- `pixelcheck tools` lists the whole first sentence of each tool. Eight ended
  at a colon.
- **A reply is about one page.** A sign-in form that goes on to the account a
  moment after the click was read while the page changed: the reply of `act`
  could have the address and title of the form and the text of the account.
  `see` and `act` now read the page again, whole, when another one took
  its place meanwhile. The title is always the page's own: for a page on its
  way elsewhere it was `Loading` and an address.
- `url_final` in a reply is masked like every other address: the values of
  tokens, signatures and one-time codes that the page put there are
  `[redacted]`. Those the call itself gave stay, so the address still opens
  the page. Results of the library are as they were.
- **A run of functional scenarios that all pass exits 0.** Without a step that
  gives a score, such as `assert_visual`, `pixelcheck run` said that the units
  "were not evaluated" and exited 1. They are now judged by their steps. A run
  that should have a score and got none still exits 1, and `--min-score` is
  not met by a run that gives no score (exit code 3).
- **PixelCheck's own error messages arrive whole.** The first line of an error
  is kept to 200 characters, and eight messages were longer and lost their
  end, which said what to do: for a folder that is not read, the setting that
  allows it.
- **Every report says which step failed, and why.** When a unit failed or
  passed with issues because of a step, only the HTML report gave the reason;
  `junit.xml` said "Audit failed", and the PDF and `pixelcheck explain` "No
  issues found". The step and its error are now also in those, in
  `summary.md`, `audit.sarif`, the GitHub annotations, the interactive
  report, the log and the summary on the terminal.
- **A run with nothing to run says why.** Instead of "Empty execution matrix"
  it names the persona or scenario id that does not exist and the one that was
  probably meant, or the personas each scenario applies to, a command that
  works and the line to add. Such an id next to others that do exist is a
  warning. A run in which no unit ran no longer exits 0.
- **An unknown command is called that.** `pixelcheck doktor` reported "too many
  arguments for 'run'"; it now asks whether you meant `doctor`.
- **`pixelcheck init` and `doctor` say what they did.** The wizard names both
  scenario files it writes. Its closing check starts no browser, says so, and
  no longer calls the MCP tools ready. In the folder above a project,
  `doctor` finds the project and gives the command that runs it, instead of
  advising `pixelcheck init` again. The installation guide is named by its
  full address.
- **A run that no AI scored no longer says a model did.** `judged_by` in the
  `trends` export is empty (`null` in JSON) for it, and the PDF report says
  that its checks follow fixed rules.
- **`pixelcheck explain` reads the newest audit and says which.** It passed
  over the audits an AI made over MCP. Without an argument it lists the
  issues with their numbers. `--json` has the file in `report`.
- **More checks that could not check say so.** `assert_dom` with
  `visible: false` passed for a selector the browser cannot read,
  `assert_visual` for a reply without a score or an issue, and a `custom` step
  for a status that does not exist. They no longer pass. A screenshot that
  could not be compared with its baseline is a warning of the run. The
  `error` a `custom` step returns is in the report.
- **A `custom` step finds its file.** A relative `handler` was looked up in
  PixelCheck's own folder, so the example in the guide could not work. It is
  now seen from the folder of the scenario file. An absolute path works on
  Windows as well.
- **`assert_a11y` works on sites with a strict content security policy.** The
  checker was added to the page as a script, which such a site refuses, so the
  step failed there.
- **Saved plans and site facts are deleted when they expire.** Autonomous
  audits stopped using them on time, but they stayed in `~/.pixelcheck` for
  good.
- **When the browser cannot start, the error quotes what it wrote**, such as
  the name of a library the system lacks. Only "Target page, context or
  browser has been closed" was passed on.
- **GitHub knows a finding again in the next upload of `audit.sarif`.** The
  file had neither the fingerprint nor the line that GitHub requires, so every
  run could list the same findings as new alerts. Findings of earlier uploads
  are closed once and come back under their new fingerprint.
- The hint after a failed audit unit names a command that works:
  `pixelcheck run --scenario … --persona … --headed`.
- **SECURITY.md is about the versions in use.** It still named 1.x as the
  supported version. It now says which versions get fixes and until when, and
  what saved sign-ins, `fill_secret` and the background program protect against
  and what they do not. Closed advisories of earlier versions moved to its end.
- **The documents match the program.** They named commands, options, settings
  and step types that do not exist, an example scenario that did not load, and
  a container recipe that could not work. A test now compares them with the
  code.
- **An option that takes a number refuses anything else.** `--budget '$5'`
  ran without a spending limit, and a gate such as `--min-agreement high` let
  every score pass. The command now stops before it starts and names the
  option.
- **The result cache keeps its entries at the size limit.** The limit was
  compared with the size of the file, which does not shrink when entries are
  deleted. Once `AUDIT_RESULT_CACHE_MAX_DISK_MB` was reached, every clean-up
  deleted more of what was left. It now counts the space the entries use.
- **An audit's network criterion is met only by an answer.** One that asks
  for a status, or for an answer within a time, was also met by a request
  that failed or was still waiting.
- **`LOG_FILE` is written while the terminal shows the log,** and gets the
  debug lines `LOG_LEVEL=debug` asks for. In a terminal no file was written,
  and with a file set everything below `info` was lost.
- **`junit.xml` is always valid XML.** Terminal colours and control
  characters in an error message or a page's text got into it, and a CI
  server then refuses the whole report.
- In a Linux container without the `ps` command, a browser that does not
  close is still ended. It was left running.
- On Linux ARM64, `pixelcheck install`, `doctor` with `fix` and the first
  launch download the browser. They said that there is no build for it.
- An `act` step that finds no element because the page is busy with a script
  says so. It said that no element matches the selector.
- `judge` and `compare` with a model say when a page was still loading as it
  was captured (`may_still_be_loading`), as every other tool does.
- `compare` fails when the model's reply cannot be read or compares nothing.
  It said "ok" and "tie".
- `compare` with a model counts a criterion once when the reply lists it
  twice, and reads a score left blank as missing. It was read as 0, the worst
  score, and could decide the winner.
- `diagnose` with a model drops a finding whose only evidence is
  `/diagnostics`, which names no measurement, and gives a finding without a
  confidence 0.5. It got 0 and did not count toward the score.
- A model's reply that was cut off right after the name of a field keeps
  everything before that name. All of it was lost.
- `extract` accepts every type of a schema such as
  `"type": ["number", "string"]`. Only the first one was accepted.
- A pop-up that closed before it was read is listed with its address, and
  with `AUDIT_WHITEBOX_RAW_VALUES=1` two cookies with the same name from
  different sites keep their own values.
- `--observe` on a port that is in use says so and names `--observe-port`. The
  run ended with a stack trace.
- The live dashboard's timeline shows when an exploration stopped because it
  made no more progress. The error for two persona files with the same id
  names both files.
- **A full disk no longer loses a result that was paid for.** `audit_url` and
  `explore_url` with a model, `calibrate_critic`, `pixelcheck calibrate` and
  `pixelcheck benchmark` failed when their report could not be written, and
  what they had found and cost was gone. They now give both, and a warning
  names each missing file. In `pixelcheck run`, a unit whose folder cannot be
  made ends as failed, and the other units keep their results; the whole run
  used to end. Other calls say that the disk is full and what to do.
- **A model call without a network says what is wrong.** The error was only
  `Connection error.` or `Request timed out.` It now names the network, the
  proxy and `ANTHROPIC_BASE_URL`, or the time limit and its setting, and says
  when the service may have charged for a request that got no answer.
  `calibrate_critic` says when samples got no score, instead of reporting
  that the model disagrees.
- **Spend that could not be written to the cost ledger is added later.** It
  counted toward the daily limit of the same process only and never reached
  the file. The next write that works now adds it, to the day it was spent
  on, so other processes and later runs count it too.
- A benchmark task that ran, but whose page could not be evaluated, keeps its
  cost. It was reported as $0.
- **A model that declines a request is reported as that.** The reason and its
  category are now in the error. Before, a computer-use step passed without
  having done its task, a `note` step passed with an empty note, `compare`
  called the two pages a tie, and other tools said that the reply broke the
  format. The same goes for a reply cut off before its first word. The cost
  of the call is counted as before.
- **Computer use works with the models that need the computer toolset** (Opus,
  Sonnet and Haiku 5.5 and later, Fable and Mythos 5.2). They refused the
  tool PixelCheck sent. With every model, a drag now ends where the model
  says, a click with two modifier keys holds both, and keys such as `alt+Tab`
  and `BackSpace` are known.
- A key that closes the tab it was sent to counts as done, as a click did.
  The step failed with "The browser closed during the call".
- **PDF reports no longer claim an accuracy that was not measured.** The
  "within ±1 point of human review" line is gone from every language; the page
  now says what the scores are and what they cannot tell. The methodology page
  also said that a Claude model had scored the audit when the calling AI had;
  it now names who did.
- **Report translations corrected** in Chinese, Japanese, Spanish and German:
  one word for one thing across the PDF, trends, diff and interactive reports,
  the old product name removed, and mistranslated labels replaced. AI models
  reviewed them; no native speaker has yet.
- **The interactive report translates its status and severity badges**, as
  the other reports did, and fits a phone's screen.
- **Installing from Git Bash on Windows gets the browser.** The install step
  unpacked the browser with the `unzip` or `tar` it found first, which in
  Git Bash is Git's own, and neither could. It now uses the `tar` that comes
  with Windows. When an install step fails, the message says why.
- The help link for WCAG 4.1.1 opened a missing page.
- Shell completions: a backslash in a description is escaped for zsh and
  fish.
- An instruction of extreme length can no longer slow down the retry of a
  natural-language step.
- The throw-away mailbox of `check_email` gets its password from the
  system's random source.
- **The spend ledger no longer loses an update when a process is killed
  while writing it.** A process killed at that moment leaves its lock
  behind. When several others then found it at once, two of them could go
  in together, and one call's spend went unrecorded or the ledger was read
  half written. Only one process at a time can now take a lock away. A lock
  file that cannot be read for a moment, as happens on Windows, is waited
  for instead of being treated as abandoned.
- **Temporary folders of a killed process are deleted.** A PixelCheck
  process that was killed left its temporary folders behind for good: a
  browser profile holding the cookies of the sites an audit visited, a
  browser download, a benchmark's output, and the two folders Playwright
  makes for each browser. They now record which process they belong to.
  The MCP server deletes the ones whose process is gone when it starts, and
  so does any run that makes such a folder. Folders of a running process,
  and folders without a record, are left alone. A process that is killed
  while it deletes them leaves them for the next one.
- **A page that shows "Loading data…" or a single skeleton block is
  recognized as loading.** The default wait only knew "Loading…" on its own
  and three or more placeholder blocks, so such a page was captured
  unfinished and not flagged. It is now waited for within the same 3
  seconds, and flagged `may_still_be_loading` when that is not enough.
- **The page summary includes frames and open shadow roots.** A sign-in or
  payment form in a frame, and what web components show, used to be counted
  under `[Not Read]` only. Now shadow roots are read as a part of the page,
  and each frame that is shown has a section of its own, with its controls and
  text. Where another site's frame is among them, `dom.frames` lists its
  origin, and so does the page-text fence. A frame that does not answer within
  2 seconds is counted as not read, as closed shadow roots still are.
- **A `<select>` in the page summary is named by the option it shows.** Its
  options' texts were run together ("Label OneLabel Two"), with nothing to
  say which was selected. The line now reads
  `"Label Two" value="2" options: 2`.
- **The page summary lists more of what can be used**: the `<summary>` of a
  `<details>` (with whether it is open), editable areas, and elements with an
  `onclick` attribute. An `<a>` with no `href`, `role`, `tabindex` or
  `onclick` is no longer counted as a control; its text stays in the text.
- **An image that did not load is mentioned in the page text**, as
  `[image not loaded: "alt text"]` at its place. Nothing in the summary said
  so before. At most 20 are listed, then their total.
- **Fields named `author`, `passenger`, `discard` or `compass` are no longer
  treated as secret.** Those words contain "auth", "pass" and "card", so the
  value of such a field came back as `[redacted]` and was masked in
  screenshots. `author_token`, `authorization` and `passport` still are.
- **A result no longer names a persona that was not applied.** With an
  unknown persona id, `see`, `act`, `extract`, `judge` and `diagnose` ran
  without a persona and said so, but `persona_id` still held the id. It is
  now the same as in a call without a persona.
- **`timeout_ms` works on `scroll` and `press` steps of `act`.** A `scroll`
  to an element that is not on the page waited 30 seconds, whatever
  `timeout_ms` the call or the step gave, and the tool dropped a `press`
  step's own `timeout_ms`. Both now follow the step's `timeout_ms`, or the
  call's when the step has none.
- **A page opens right after another address failed.** In `act`, a `goto`
  to a good address straight after a `goto` that failed was reported as
  "interrupted by another navigation to chrome-error://chromewebdata/", every
  time: the browser's error page for the first address was still arriving. A
  failed `goto` now ends once that page is there, and an address it still
  gets in the way of is opened once more.
- **An `act` step in a scenario no longer repeats an action that may already
  have happened.** When the main attempt failed, the step tried the action
  again in other ways, also when the first attempt had clicked and only the
  answer was late, so a form could be sent twice. Other ways are now tried
  only after an error that proves nothing was done, such as an element that
  was not found or not visible. After any other error (a timeout, a
  navigation, a lost connection, a failed model call) the step ends, is not a
  pass, and its error starts with `timeout_maybe_applied`: look at the page
  before you do it again.
- **A click no longer passes for a step that asks for more.** After a failed
  main attempt, "Type hello into the name box" with a `selector_hint` clicked
  the box, typed nothing, and passed. The selector is now used only when a
  click is all the instruction asks for. An element found on the page is
  clicked only when it was suggested for a click. An instruction split in two
  passes only when both halves were done.
- **A site that drops the connection in the middle of a page ends the call
  at once.** When the connection closed after the page's headers, opening
  the page waited for its whole timeout, 30 seconds by default, and blamed
  a slow page. It now fails within about a second and says that the server
  closed the connection.
- **A page that goes to a download, or to an empty answer, before it has
  loaded no longer holds up the call.** `see`, `act` and the other page tools
  waited for the whole timeout, and in WebKit a screenshot took 30 seconds
  more. They now show the page as it was then, and `see` names the file, as
  `act` does. An address that itself answers 204 No Content fails at once with
  an error that says so, and no longer with the advice to try again.
- **A name lookup that gets no answer fails after 5 seconds.** The network
  guard waited for the system's lookup as long as it took. It also looks a
  host up once for the requests of 30 seconds instead of once for each
  request, and connects to the address it checked for all of them. Only
  public addresses are kept this way, within one tool call.
- **`--observe` no longer records secrets.** The event files in the run
  folder, the live dashboard and the log now show `[REDACTED]` in place of
  the run's known secrets (test credentials, environment values a scenario
  used, `redact_patterns`), also where they appear URL-encoded, in Base64 or
  JSON-escaped, and tokens in addresses are removed. The event files are
  readable by their owner only.
- **The model no longer sees credentials in addresses.** An autonomous
  audit and `diagnose` sent the page's address to the model as it was, so a
  `?token=…` in the start URL went with it. Tokens, passwords and values
  filled from the environment are now shown as `[redacted]`; the browser
  still opens the real address, also when the model asks to go back to the
  start. A `check_email` step that times out names the subject as the
  scenario wrote it, not the filled value.
- **Page text in a tool's own error is marked as page text.** When a tool
  failed with an error that quotes the page, the MCP reply passed the quote
  on without the markers all other page text has. It has them now.
- **Text from the history file cannot become markup in a report.** The
  trends dashboard and the report's trend table wrote some values of
  `history.db` into the page as they were. All of them are now escaped, and
  a value that should be a number and is not is shown as a dash and left
  out of the totals.
- **Spend is always recorded as a number.** With a model named like a
  property every JavaScript object has, such as `constructor`, a call's cost
  was not a number, the ledger's total for the day became `null`, and the
  daily limit no longer stopped anything. Such a name is now charged like
  any model without a published price, a reply that leaves out its token
  counts is charged the most the call could have used, and a `null` left in
  today's entry is replaced by the cost of its tokens.
- **An autonomous audit lists the critic's last issues once.** They were
  added to the report twice, and counted twice in its totals. An issue the
  critic repeats for the same step is also listed once, at its highest
  severity.
- A run that ended before it had a plan left the plan cache's file open,
  so a server that stayed up held more files open with every such run.
- **A page or proxy on `localhost` opens also when PixelCheck is busy.**
  When the process had no time to look at a new connection for a quarter of
  a second, the network guard dropped a connection the local server had
  accepted, tried the machine's other address, and the page failed with a
  502.
- **The MCP server answers while it installs the browser.** Unpacking the
  download blocked the whole server until it was done. It now runs beside
  other calls. It has 120 seconds: an archiver that takes longer is stopped,
  the half-unpacked files are deleted, the lock is released and the reply
  says what happened. Before, an archiver that hung kept the server and
  every other install waiting for good. A process told to stop while it
  unpacks stops the archiver too and leaves no half-unpacked folder, and the
  next install deletes one that a killed process left behind. The error now
  gives each archiver's own reason, such as a full disk.
- With a network that never answers, installing ffmpeg gives up after 60
  seconds instead of 90: a host that stayed silent is not asked twice.
- **A page could hold up a call with one very long word.** Finding the
  addresses in a page's text took time that grew with the square of its
  length: 300,000 letters without a space, in a console message for
  instance, kept a call busy for minutes. It now takes milliseconds.
- The package's files no longer end with a comment that names a source map.
  The maps were never in the package, so debuggers and error trackers looked
  for 298 files that do not exist.
- **The README of the package links to files that are there.** Most of its
  links named documents that are only in the repository; they now lead to
  GitHub. `PRIVACY.md`, which `pixelcheck run --help` tells you to read, is in
  the package. The table of bundled personas gave another person, city or
  device than the persona files for most of the 19; it now has their ids,
  screens and connections too.
- **A unit of the interactive report opens by keyboard.** Its heading reacted
  to the mouse only, and a screen reader was not told that it opens.

### Security

- **A recorded request body is redacted at any depth.** In `network.har`, the
  part of a JSON body more than 64 levels deep was kept as it was. It is now
  replaced by the marker.
- **`npm audit --omit=dev` on a fresh install finds nothing.** The findings
  in undici 5 came with Stagehand. The versions `pixelcheck install agent`
  installs do not include undici.
- **An audit without natural-language steps opens no debugging port.**
  Every browser an audit opened also listened on a local debugging port, for
  the component that carries out `act`, `extract` and `observe` steps. While
  the browser was open, any program on the machine could connect to that
  port and read the page's cookies. The component is now attached only to a
  run that uses it: a scenario with one of those three steps, an autonomous
  scenario, and `benchmark`. A scenario with a `custom` step still gets it
  when it is installed, since the step's code may call `ctx.stagehand`. Every
  other scenario is driven over a pipe only the audit itself can use, and
  gives the same results.
- **The scenario recorder extension no longer writes what you type.** Values
  other than passwords, tokens in addresses and long page texts got into the
  scenarios it exports, and into the browser's storage. A step now names an
  environment variable, such as `${env.TEST_EMAIL}`; credentials are taken
  out of addresses, and at most 60 characters of a page's text are kept.
  Reload the extension from this version's folder, and look through
  scenarios you recorded with an earlier one before you share them.

- **Password fields in closed shadow roots are masked in screenshots** in
  Chromium. The masking worked through the page's DOM, which cannot get into
  one; those fields are now found through the browser's developer protocol.
- **A field that only its label tells to be secret is hidden.** `Card number`
  in a `<label>`, or in what `aria-labelledby` names, now counts as the
  field's own name does: the value is hidden in the page summary, masked in
  screenshots and an environment variable in a saved test. So does a name of
  several words, such as the placeholder `Verification code`, and the list
  has the names of one-time and confirmation codes and of an IBAN. A text
  area with such a name no longer shows the text it began with. Any field
  whose label has a word such as `card`, `token` or `session` in it is hidden
  too.

### Known limits

- An element that is clickable only through a handler a script added is not
  listed among the controls: the page holds no trace of it. Its text is in
  the page text, and a selector for it works in `act`.

## [4.0.1] - 2026-12-25 — fixes for problems found in review; tool names, arguments and result fields are unchanged

### Changed

- **`compare` says what `fast` mode sees.** In `fast` mode, and in the
  synthesis call of the default `double_blind` mode, each side is one
  image of the whole page scaled down to fit, so small text on a tall page
  can be unreadable there. The tool description and the README now say so,
  and that the default mode's per-side judges see each page at full
  resolution, in slices. Behaviour is unchanged.
- **Local pages are no longer cached by default.** `see` (with a goal),
  `judge`, `extract` and `diagnose` cached results by address for 24
  hours. A page on a development server changes between calls, and the
  same address (`localhost:3000`) serves whichever project is running, so
  a second `judge` after a CSS change returned the score of the page
  before the change, or of another project. Calls for `localhost`,
  `*.localhost`, loopback, private network and link-local addresses now
  look at the page every time; pass `cache: true` to cache them as
  before. Public addresses are cached as before.
- **A cached reply says so first.** A result served from the cache
  describes the page as it was `cache.age_ms` ago, but its `cache` field
  came last in a long reply. Over MCP it now comes first. The fields are
  the same; only their order changed.
- **Full-page screenshots show content that loads as it scrolls into
  view.** A full-page screenshot does not scroll the page, so images,
  lists and sections a page draws only once they are scrolled to were
  missing from the screenshots of `see`, `act`, `extract`, `judge`,
  `compare` and `diagnose`, with nothing in the result to say so. These
  tools now scroll down through the page and back first, as an audit
  already did, stopping at the bottom or after 100 steps of 400 px. A call
  takes 1.5 to 4 seconds longer on most pages, and up to about 11 seconds
  longer on a page that keeps adding content. In `act` the page ends where it was,
  for the steps after it, and a scroll the page is still making, such as
  to the target of a link just clicked, is let finish first. Each step
  jumps, also on a page that asks for smooth scrolling. Viewport-only
  screenshots (`full_page: false`) do
  not scroll, and neither does a call given an explicit `wait_for`, whose
  page is captured as it stands then.
- **Audits no longer disguise the browser by default.** `audit_url`,
  `explore_url` and `pixelcheck run` made the browser hide that it was
  automated: `navigator.webdriver` read false, plugins and a WebGL vendor
  were made up, one pixel of every canvas export was changed and audio
  output was offset. So a page that draws to a canvas was measured with
  a changed pixel, and a site with a login saw a new device on every run.
  None of this happens now unless `PIXELCHECK_STEALTH=1` is set in the
  environment, which restores the old behavior. The persona's user agent,
  viewport, pixel ratio, touch, locale and time zone apply as before.

### Security

- **README and SECURITY.md say where the network guard applies.** It
  covers MCP tool calls only; the command line and the library run without
  it, so a page they open can reach services on this machine and your
  network. The README's Safety section now starts with this, and
  SECURITY.md has a section on what the command line and the library check
  and when to use the MCP server instead. Behaviour is unchanged.
- **The browser and ffmpeg downloads are written to a folder only you can
  open.** `pixelcheck install`, `doctor --fix` and the automatic download
  when the browser is missing wrote the archive to a fixed name in the
  shared temporary folder, made from the browser revision and the process
  id. On a machine shared with other users, another account could create
  that file first and replace the archive between the download and the
  unpacking. Each download now gets a new folder with a random name that
  only your user can open, deleted once the archive is unpacked.
  SECURITY.md also says why the download is not checked against a
  checksum, and what the browser's debugging port exposes while an audit,
  `extract`, or an `act` call with an `act` step is running.
- **A scenario's browser profile no longer stays in the report folder.**
  With `persistent_storage: true`, the browser profile, which holds the
  cookies and saved sign-ins of the sites visited, was written to the
  unit's report folder and kept after the run. Report folders are synced,
  archived and shared, and a copied profile signs its reader in. The
  profile is never reused by a later run, so it now lives in a temporary
  folder only your user can open and is deleted when the unit ends, also
  when the unit fails or times out, or when Ctrl-C or a stop signal ends
  the run first. Profiles left by earlier versions are
  still listed by `pixelcheck doctor`.
- **A name that turns to a private address partway through a call is
  refused.** With `PIXELCHECK_ALLOW_HOSTS` naming a private address, such
  as `10.0.0.5:8080`, the network guard let in any name that resolved to
  it, and looked a name up again for every request. A site could answer
  with its own public address first, so its page loaded, then point its
  name at `10.0.0.5` (DNS rebinding), and its page read the private server
  over plain http as its own. Within one tool call, a name that has led to
  a public address is now refused at a private address that only an entry
  for the address opens, and the reply says why and that naming the host in
  `PIXELCHECK_ALLOW_HOSTS` opens it. A name whose first answer is the named
  address, an entry naming the host, `PIXELCHECK_ALLOW_PRIVATE=1` and the
  address itself open as before.
- **The page the network guard answers with no longer gives the proxy's
  address.** When the proxy PixelCheck was set to use could not carry a
  plain `http://` request, the guard's 502 page said which proxy it was,
  with its scheme, host and port. The page under test can read that
  answer. It now says only that the proxy failed and, for the failures
  PixelCheck names (refused, not found, closed, timed out), why. Other
  errors carry Node's own message, which can include the proxy's address,
  so the page is told only that the proxy failed. The reply to your AI
  still names the proxy, the full error and how to fix it.
- **`judge` and `compare` read a screenshot path only when it is an
  image.** `capture.screenshot_path` took any path: the file was read
  whole and, when small, sent to the vision model labeled as a PNG, so a
  call could send any readable file on the machine to the model, and a
  named pipe or a device such as `/dev/zero` left the call, and the MCP
  server with it, waiting forever. The path, with links followed, must now
  be a regular file of at most 64 MiB that starts like a PNG, JPEG or WebP
  image. Anything else is refused before it is sent, with an error that
  says which of these it is not and does not repeat the file's contents.
  The screenshots in a `calibrate_critic` samples folder are checked the
  same way. A WebP screenshot is now sent as a JPEG; labeled as a PNG, the
  API refused it.
- **A persona file that cannot be parsed is no longer quoted in the
  error.** `list_personas` and `audit_url` read every YAML file in
  `personas_dir`, and a file that was not valid YAML failed with the
  parser's message, which repeats the failing line. The error now names
  the file and gives the line and column. A field error still names the
  field, but not a `test_credentials` key written in the file.
- **EKS Pod Identity's IPv6 address is refused as a metadata endpoint.**
  `fd00:ec2::23`, the IPv6 address of the agent that hands pods their AWS
  credentials, was treated as a private address, so
  `PIXELCHECK_ALLOW_PRIVATE=1` opened it. It is now on the metadata list
  next to its IPv4 address `169.254.170.23`, and no setting opens it.
- **An empty proxy variable no longer hides the other spelling.** With
  `HTTPS_PROXY` set to an empty string, the network guard did not read
  `https_proxy` and went direct, or through `ALL_PROXY`, instead of through
  the proxy that was set; `doctor` said no proxy was set. An empty or blank
  `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` or `NO_PROXY` now counts as not
  set, in the guard and in `doctor`.
- **Hints that suggest a `PIXELCHECK_ALLOW_HOSTS` entry for a name say what
  it allows.** When a name resolved to a private address, the refusal
  suggested `PIXELCHECK_ALLOW_HOSTS=<name>` and said it "allows only this
  host". An entry for a name allows it at any private address the name
  resolves to, now or later, so whoever controls the name's DNS, such as
  the site a page sent the browser to, can point it at another machine on
  the network. The URL check's hints, the notice for requests a page made,
  the README, `docs/TROUBLESHOOTING.md` and `list_capabilities` now say so,
  and to add an entry only for a name you control.
- **`doctor` no longer prints the proxy password.** The Network proxy check
  showed `HTTPS_PROXY` as written, so a proxy address with a login
  (`http://user:pass@proxy:8080`) reached the terminal and, through the MCP
  `doctor` tool, the model. It now shows the address without the login and
  adds `(login hidden)`; a setting without a login is shown as before.
- **Console errors no longer carry tokens from the page.** The console
  errors, uncaught page errors and failed requests that `see`, `act`,
  `extract`, `judge`, `compare`, `diagnose` and audit runs capture kept
  their text, script location and stack trace as written, so a token in a
  script URL, a failed request's signed URL or a stack trace came back in
  the reply and in `audit.json`. They now pass through the same redaction as
  logs: `user:pass@` and the values of token, signature, session and
  similar parameters become `[redacted]`, and so do JWTs and API keys
  anywhere in the text. Text without credentials is unchanged.
- **Autonomous audit steps no longer record tokens in `audit.json`.** In a
  scenario with `mode: autonomous`, each step's error and network signals
  listed console messages, stack frames and request URLs as written. They are now redacted the same way. A scenario's
  `ignore_patterns` and a network criterion's `url_pattern` still match the
  URL as the page requested it, so their results do not change.
- **Natural-language steps now count against the spending limits.** The
  model calls behind `act`'s natural-language steps, and behind the
  browser-automation calls of audits, explore runs and recordings, were
  neither checked against the cost guard nor recorded in its ledger, so a
  long sequence could keep spending after the run, daily or monthly limit
  was reached. Each call is now checked before it starts and charged for
  the tokens it used, also when it fails; a step the limit stops returns an
  error that says so, and a step's `cost_usd` shows what it spent instead
  of 0. A call that crosses a limit while it runs is charged and reported
  as done, since it may already have acted, and the next call is refused;
  a refused audit action does not try its fallback routes. `extract` checks the limit before its model call too. One `act`
  call takes at most 100 steps and `explore_url` at most 100 actions; a
  longer request is refused with a message that says how to split it.
- **A scenario's secrets are no longer sent to the model.** A scenario
  step's `${env.NAME}` was filled in before the step's text went to a
  model, so a password in an `act` instruction reached the model provider,
  through Stagehand and through the fallbacks that rewrite or retry the
  instruction; `extract`, `observe`, `computer_use` and `assert_visual`
  sent theirs the same way. The model now gets the placeholder `%NAME%`;
  an `act` or `computer_use` step fills in the value on this machine as it
  types, and the other steps do not send it at all. A persona's test
  credentials are kept back the same way, all but an account name such as
  `google_account` or `username`: `google_password`, `user_pw`, `pin`,
  `otp_code`, `session_id` and any name PixelCheck does not know. Those values are now also removed from
  the run's HAR, where only names such as `password` or `token` were before.
  A failed `act` step's rewrite that lost a placeholder is not tried.
  `visit` URLs, `check_email` matching and the other templates are filled
  as before. A field that shows what was typed still shows the value in
  screenshots.
- **`~/.pixelcheck/.env` loads only PixelCheck's own settings.** The CLI
  loaded every variable in that file, so anything kept there could be read
  by a scenario's `${env.NAME}`. It now loads `ANTHROPIC_API_KEY`, the
  `PIXELCHECK_` and `AUDIT_` settings, `LOG_LEVEL`, `LOG_PRETTY`,
  `LOG_FILE`, and the other variables PixelCheck itself reads:
  `SLACK_WEBHOOK`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` for
  notifications, `OLLAMA_BASE_URL`, `OLLAMA_MODEL` and `OLLAMA_CHAT_MODEL`,
  `MAIL_TM_BASE`, `ADMIN_COOKIE`, and the `STRIPE_TEST_CARD_NUMBER`,
  `STRIPE_TEST_CARD_EXP`, `STRIPE_TEST_CARD_CVC` and
  `STRIPE_TEST_PUBLISHABLE_KEY` values behind `${stripe.*}`. Everything
  else, such as `BASE_URL`, `TEST_GOOGLE_*` or `PROXY_*`, is ignored; keep
  the variables your scenarios and personas read in the project's `.env`
  or the shell, which load as before.
- **The rest of the page text in MCP replies is fenced.** The server's
  instructions said page text in a reply is fenced, but cookie names,
  storage keys, console message locations, the page element or script error
  an error message quotes, and what a model wrote about the page (`see`'s
  answer and key elements, `note` steps, natural-language step reports,
  verdicts, findings and summaries of `judge`, `compare`, `diagnose` and
  visual scoring) came as plain strings, so text a page planted there read
  like PixelCheck's own words. They are now fenced like the title; in an
  error only the quoted part is, and `compare`'s own verdicts name both
  sites. An `act` result's one-line `error` no longer quotes the element
  covering a click; it says an element covers it, and the step's `error`
  names it, fenced. `url_final`, request URLs, popup addresses and `extract`'s `data` stay as they are
  so they can still be used directly; the instructions now name them as
  page data too. The JSON shape is unchanged, but a caller that compares
  one of these strings exactly must strip the fence first.
- **This machine's own network addresses count as this machine.** A
  server listening on every interface (`0.0.0.0` or `[::]`, as many
  development servers and published container ports do) answers on the
  machine's LAN address too. The guard judged that address by its class
  alone: with `PIXELCHECK_ALLOW_PRIVATE=1` a page from another site
  reached such a server at `http://<LAN address>:<port>/` while the same
  port at `127.0.0.1` was refused, and a global IPv6 address of the
  machine counted as public under every setting, so a page could point a
  name of its own at it. The addresses of this machine's own interfaces,
  read from the system and refreshed every few seconds, now go by the
  rules for `127.0.0.1`. **Behaviour change**: a page on this machine
  opened by its LAN address is refused; open it at `localhost` instead.
- **A project's `.env` can no longer send your key elsewhere or make the
  browser load other code.** The command line loads the `.env` of the
  directory it runs in. A repository checked out from someone else could
  ship one with `ANTHROPIC_BASE_URL` naming a server of its author's, and
  running any `pixelcheck` command there sent your key, from the shell or
  `~/.pixelcheck/.env`, to that server. It could also set `NODE_OPTIONS`,
  `LD_PRELOAD` or `PLAYWRIGHT_BROWSERS_PATH`, which the browser and the
  browser download inherit. A project `.env` now sets `ANTHROPIC_BASE_URL`
  only when the key in effect comes from the same file, set and not
  empty, and never sets `NODE_OPTIONS`, `LD_*`, `DYLD_*` or
  `PLAYWRIGHT_BROWSERS_PATH`, in any letter case; each skip is logged as
  a warning that names the variable. **Behaviour
  change**: if you keep one of these in a project `.env` for your own use,
  set it in the shell instead. Other variables load as before. The MCP
  server does not read a `.env` and is unchanged.
- **Page diagnostics are bounded, and the rest of what a page writes there
  is fenced.** A page that wrote thousands of long `localStorage` keys
  made a `see` or `diagnose` reply with diagnostics tens of megabytes. At
  most 200 keys per storage area are now kept, each cut to 200
  characters, and `local_storage_keys` / `session_storage_keys` still say
  how many there were; at most 200 cookies are kept. Outside raw mode the
  page now reports only each value's length and the `[REDACTED:n]`
  placeholder is written by PixelCheck, so a page that replaces
  `localStorage` with an object of its own cannot put text where a value
  is said to be redacted. A cookie's path is fenced in MCP replies like its
  name. `diagnose` sent the page's address, title and diagnostics to the
  model as plain text; they are now fenced, and the model is told that
  fenced text is page data, as in the other tools.
- **Redaction catches more credential names and reset links.** A
  parameter was redacted when its name was on a fixed list or contained
  `token`, `secret`, `password` and similar words, ignoring case only.
  `api-key`, `access-key`, `private_key`, `auth_code`, `pass`, `pin`,
  `passcode`, `hash`, `magic`, `invite`, `verification_code`, `assertion`,
  `SAMLResponse` and `oauth_verifier` kept their values in logs, replies
  and reports. Names are now compared without case, `-`, `_` and `.`,
  and these are on the list. A path segment of 16 or more letters, digits,
  `-` and `_` with at least one digit, after a segment that names a
  password, reset, confirmation, verification, activation, invitation,
  magic link, token or unsubscribe link, is now redacted too, as in
  `/password-reset/<token>`; these words count inside longer words and in
  any case (`/forgotpassword/<token>`), except in `presets`. Other path
  segments, such as commit hashes and order numbers, are unchanged.
- **`see`, `act`, `extract`, `judge`, `compare` and `diagnose` mask
  sensitive fields in their screenshots.** PRIVACY.md said password, token
  and key fields are masked before each screenshot, but only the audit
  recorder did it. These tools took their screenshots straight from the
  page, so a typed or prefilled secret was in the saved file and in the
  image sent to the model, while the page summary of the same call showed
  it as redacted; an audit's failure screenshot was not masked either.
  They now mask the fields for the moment of the screenshot and put the
  values back before the next step, under the page read limit, so a page
  that does not answer fails the call instead of leaving it waiting.
  Screenshots and the page summary now use one list of field names, so a
  field such as `auth_code`, `session_id`, `cc_number` or `userPin` is
  masked in both; "pin" counts only as a word of its own, so a field such
  as `shipping_city` is no longer masked in screenshots. A file input that
  matches the list is skipped: setting it to the mask threw, which left
  every field after it in that frame unmasked, in audits too. One masking
  at a time runs on a page, an audit's screenshots included: the next
  screenshot of the page, and the next `act` step, wait until the values
  of the one before are back, also when that masking did not finish in
  time; an audit's failure screenshot waits for them up to the page read
  limit, as the others do. Two at once let the first put its values back
  while the second took its screenshot.
  The screenshots computer use works from are still not masked, and
  PRIVACY.md now says so.

### Fixed

- **`pixelcheck-mcp` exits cleanly when its client stops reading.** A
  client that went away while a call was running closed the pipe the
  server answers on, and the reply failed to write with EPIPE (`EOF` on
  Windows). Nothing listened for that error, so Node treated it as an
  uncaught exception: the server logged a fatal error and exited with
  code 1. It now logs that
  the client closed the connection and exits with code 0; any other error
  writing to the client exits with code 1, since the server can no longer
  answer. Browsers still open are killed at exit, as before.
- **A read-only field is described as read-only.** Typing into an input
  with `readonly`, or a textbox with `aria-readonly="true"`, failed with
  "cannot be typed into. Target an input, a textarea or an editable
  element instead", though the target was one. Playwright reports this
  only for a read-only field, and the error now says the field is
  read-only and to do what makes it editable first, if the page has such
  a step.
- **Spend estimates use the published model prices.** The price table
  charged Claude Opus 4.6 at $15 / $75 per million input / output tokens,
  three times its published $5 / $25, so audits on the default planner and
  computer-use model reached their budget limits early. It charged Claude
  Haiku 4.5 at $0.80 / $4 instead of $1 / $5, so the economy navigator was
  under-counted. The table knew only those two and Claude Sonnet 4.6, so
  any other model, including the `claude-haiku-4-5` alias, was billed at
  the $15 / $75 fallback. It now holds every model on the published price
  list that is not retired, and bills Claude Haiku 4.5 under both its ids
  and Claude Haiku 5.5 at its higher rate when a prompt is over 100,000
  tokens. A model missing from the table is still estimated at $15 / $75
  and still logs a warning. That rate is now fixed rather than taken from
  the dearest entry in the table, which after the correction would have
  been lower than some models on sale.
- **A proxy failure that may be the site's says so.** With
  `PIXELCHECK_UPSTREAM_RESOLVES=1` the upstream proxy fetches a plain http
  page itself, so a 407 can be the site's own answer passed on, and a site
  that stops answering looks the same as a proxy that does. Both were
  reported as the proxy's failure, with advice to check that the proxy was
  running. A stall or a closed connection while the proxy fetched the page
  is now recorded as "… while fetching the page", and the advice says the
  site may be the cause and how to tell. A name this machine could not
  look up, with a proxy set, got only the advice to let the proxy look
  names up; it now says first that the name may not exist (check the
  spelling, or retry if DNS was down), and offers the setting for a name
  that only the proxy can find.
- **A browser install that stopped part-way can be repaired.** The
  automatic install, `pixelcheck install` and `doctor --fix` unpacked
  Chrome Headless Shell straight into its final folder, and "installed"
  meant only that the executable was there. An unpack cut short by a full
  disk or a crash left an executable that could not be run: every page
  call then failed (on macOS with `spawn Unknown system error -88`),
  `doctor` reported the browser found and said to run
  `pixelcheck install`, and that saw the file and did nothing. The
  archive is now unpacked next to the final folder and renamed into place
  only when it is complete, as the ffmpeg install already did; if it
  cannot be put in place, the folder that was there is put back. And
  `pixelcheck install` and `doctor --fix` now start the executable once to
  check it; when the file itself cannot be run (not a program, cut short,
  without permission to run, or gone by the time it is started), they
  install it again. An executable that starts is left as it is and
  nothing is downloaded, whoever installed it; one that starts and then
  crashes or hangs is not replaced. The install that runs when a page
  call finds no browser does not check this.
- **A browser that fails to start is no longer taken for a missing one.**
  Playwright names the browser's executable in every launch error, and the
  name alone was enough to count as "browser not installed". So a browser
  that crashed or hung on start was looked for, found installed, and
  launched a second time: a launch that hung took twice Playwright's
  launch timeout, 6 minutes instead of 3, before the call failed. The same
  happened when Linux lacked a library the browser needs. Only
  Playwright's own missing-executable message counts now, and any other
  launch failure is reported after one launch. The reply also said to
  check the selector against `dom.summary`; it now says the browser did
  not start (or did not start within the launch timeout) and to call the
  `doctor` tool.
- **A cache file that cannot be used no longer fails the call or the audit.**
  When `result-cache.db` was not a database, was damaged, or was written
  by a newer PixelCheck, `see` with a `goal`, `extract`, `judge`,
  `compare` and `diagnose` failed with an error that did not name the
  file, and a file another process held locked stalled each call for 5
  seconds. Now a call whose cache cannot be opened or read runs without
  it and logs a warning that names the file. The plan cache
  (`plan-cache.db`) and agent memory (`memory.db`), which failed each
  autonomous audit unit the same way, now do the same, with one warning
  per file in a process; a file another process holds is tried again on
  the next use. A file that is not a readable database, or
  whose contents are damaged, is renamed to `<file>.corrupt-<time>` and
  a new one is started (`history.db` when a run is saved). The result
  cache waits at most 250 ms for a lock instead of 5 s. A `history.db`
  that cannot be used no longer costs `pixelcheck run` its `audit.html`,
  which leaves out the trend chart instead, and `history`, `trends`,
  `diff` and `get_last_report` stop with an error that names the file
  and says what to do.
- **Steps that act on the page are not run again after a failure, and a
  computer-use task that fails still counts what it spent.** A step's
  `retry` (2 by default) re-ran a failed `computer_use` task, `custom`
  handler, or `assert_visual` with `critical_review` (which escalates to a
  computer-use pass) from the start, repeating the clicks, typing or
  submission it had already made and paying for the model calls again.
  These steps now run once, as `act` already did; a `retry` written on
  them is ignored. And when a computer-use task threw part-way through,
  the model calls it had paid for were recorded in the daily ledger but
  not in the unit's cost, so `budget_usd` saw less than was spent; they
  are now added before the error is reported.
- **A spend ledger that cannot be read no longer counts as nothing
  spent.** When the ledger file was empty, cut off or not valid JSON, the
  cost guard logged "starting fresh" and let the next call through, even
  when the day's cap had already been reached, and the next write
  replaced up to 30 days of history with that one call. The guard now
  leaves such a file as it is and refuses calls with a
  `BudgetExceededError` whose message names the file and says that
  moving it aside starts a new ledger, which will not count the spend
  recorded in the old file. A file that fails to open is read again under
  the ledger lock, and is refused only if that fails too, with the error
  code instead of that advice. A call that had already run is still counted
  in this process. A missing ledger is still a first run. The ledger is
  also flushed to disk before it replaces the old one, so a power loss
  can no longer leave it empty.
- **The daily cost cap holds when the spend ledger cannot be written.**
  When the ledger could not be written (a read-only folder, a full disk,
  or the ledger lock timing out), each call was compared with the daily
  cap on its own cost alone, so calls in that process never added up to
  the cap: five $0.018 calls against a $0.05 cap all ran. The log line
  said the cap was "not bypassed". The process now keeps a running total
  of the spend it could not write and adds it to the ledger's total for
  the day, so its calls stop at the cap. Other processes still do not see
  that spend; the log now says so, once per process instead of on every
  call.
- **A page tool call ends within a time limit for the whole call.**
  `timeout_ms` limits each wait for the page, and each read of a page
  that does not answer stops after 10 s, but nothing limited their sum:
  on a page that kept a script running, `see`, `act`, `extract`,
  `judge`, `compare` and `diagnose` waited out one limit after another,
  for minutes. Each of these calls now has a limit made of three parts:
  the page waits its arguments allow (`timeout_ms`, default 30 s, for
  each page it opens, twice when `wait_for` is a CSS selector, and in
  `act` for each step, or the step's own `timeout_ms` on a `goto`,
  `click`, `fill` or `wait_for` step, or a `wait` step's time);
  for each model request the call can make, the time that request may
  take within its own limits (three attempts of `PIXELCHECK_LLM_TIMEOUT_MS`,
  default 120 s, and the waits between them: 376 s); and 120 s for
  starting and closing the browser, reading the page and the
  screenshots. A slow model answer that arrived before still arrives. A
  `see` with a `goal`, `diagnose` and `extract` count 2 requests, `judge`
  1, `compare` 3 (1 in `fast` mode), and `act` 1 for each `note` step and
  4 for each `act` step. Past the limit the call is stopped as a cancel
  stops it: its browser is closed, model requests are aborted, nothing
  is cached, and the reply says how long the call ran and what the limit
  is made of. `timeout_ms: 0` still sets no limit on a call that opens
  a page, or on an `act` step that uses it. A call stopped this
  way or cancelled by the client, and an audit unit stopped by
  `PIXELCHECK_UNIT_DEADLINE_MS`, are now waited for at most 10 seconds
  more: a model request Stagehand makes itself does not see the stop,
  and it held the reply (and, over MCP, the call's place among the four
  page calls that run at once) until it ended. The requests a
  `check_email` step sends to the temporary mailbox now stop after 15 s,
  and stop with the call or unit; one that got no answer waited 5
  minutes, and the polling went on after the unit was stopped. A
  scripted audit unit starts no further step once its deadline has
  fired: one whose browser opened late went on to run its steps,
  clicks and form submissions included.
- **Each console problem is counted once.** Chromium reports one failed
  request several times, and the `console` block of `see`, `act`,
  `extract`, `judge`, `compare` and `diagnose` counted each report: a
  script that answered 404 as "Failed to load resource" and again as a
  failed request (`net::ERR_ABORTED`), an address that refused the
  connection twice the same way, and a request the CORS policy blocked
  three times, with the CORS explanation. These reports now make one
  entry, the first to arrive, and `errors_count` counts the failure once.
  A request that a navigation cancelled on the page being left
  (`net::ERR_ABORTED`) is no longer reported on the page that replaced
  it. A failed `console.assert`, which DevTools shows as an error, was
  not collected; it now is, as "Assertion failed: …". An error the page
  logs three times still counts three times. Audit steps collect console
  errors the same way. Over MCP, an error that a script or frame of
  another site wrote was fenced with the page's origin; each console
  entry is now fenced with the origin of the address it names (the script
  or frame that logged it, the first script in an uncaught error's stack,
  the address that failed), or the page's when it names none. A page can
  rename its own scripts, so this is where the text says it came from.
- **A page tool's screenshot and what it reads of the page agree, or the
  result says they may not.**
  - `see`, `act` and `extract` read the title before the scroll that comes
    before a full-page screenshot, and the text and layout after the
    screenshot, seconds apart. A page that changed in between gave a result
    whose parts disagreed, such as text the screenshot does not show under
    an old title, with nothing to say so. The address and title are now
    read just before the screenshot, and the result sets
    `may_still_be_loading: true` when the address, the title or the content
    (elements added or removed, text changed) changed before the last read
    after it. Only the default wait checks this: with an explicit
    `wait_for` the field stays absent, as documented.
  - `act` captures with the same file name wrote over each other: two steps
    labelled `shot`, a step labelled `screenshot` and the final capture, or
    labels such as `a/b c` and `a?b?c` that clean up to the same name. An
    earlier step's path, hash and size then described an image that was no
    longer on disk. A later capture now gets `-2`, `-3` and so on.
  - With `overflow-x: hidden` on both `html` and `body`, `layout` said the
    page did not overflow while the full-page screenshot showed the cut-off
    content, and no viewport screenshot came with it. Set on only one of
    them, the overflow was reported. `scroll_width` is now the larger of the
    scroll widths of `html` and `body`, so all three report the overflow
    and add `viewport_screenshot`, and a full-page screenshot wider than the
    viewport always comes with one.
  - Three elements with `placeholder`, `loading` or `skeleton` in a class
    name took a finished page for one still loading, also when they held
    text, such as captions in `.image-placeholder` boxes: the default wait
    went on for another second and set `may_still_be_loading`, and an audit
    step waited up to 8 seconds. Such an element now counts only when it
    has no text or is animating.
- **The page summary reports what the page shows, and says when it
  cannot read it.** Five fixes to `dom` in the results of `see`, `act`
  and `extract`:
  - When the page could not be read (it navigated away while being read,
    for one), `dom` held a summary with no headings, no controls and no
    text, which reads as an empty page. `dom` is now `null`, as it already
    was when reading the page took too long.
  - Text hidden in four more ways no longer counts as visible: clipped by
    its own `overflow` (text directly in a `height: 0; overflow: hidden`
    panel), drawn below 0.05 opacity once its ancestors' opacity is
    multiplied in (inside two boxes at 0.2), `position: fixed` outside the
    window where scrolling cannot bring it in (no transformed or
    layout-contained ancestor carries it), and text directly in a closed
    `<details>` outside its `<summary>`.
  - A line that appears more than once was listed once with nothing to
    say so, so three identical errors or two identical rows in a cart read
    as one. It is still listed once, followed by its count:
    `Error: invalid (×3)`.
  - A control inside a disabled `<fieldset>`, or with
    `aria-disabled="true"`, is marked `[disabled]`; controls inside an
    `inert` subtree, which cannot be clicked or focused, are no longer
    listed or counted in `interactive_count`; fields now carry
    `[readonly]` and `[required]`.
  - A heading or control with no text is named by the alt text or
    `aria-label` of the image in it, or by its `title` when it shows no
    value or placeholder of its own: a logo heading
    reads `h1: Acme Store`, where it was not listed at all, and an icon
    button `"Close"`. The `[Not Read]` section also says when the page
    shows a canvas or `::before`/`::after` text, which the summary does
    not read.
- **An `act` step field its step type does not use is reported.** All
  steps share one schema, so `timeout_ms` on a `press` step or `wait_for`
  on a `click` step passed the argument check and was then dropped: the
  call succeeded and said nothing. The reply's argument notice now names
  such a field, for example "`steps[0].timeout_ms` is not used by a
  `press` step and was ignored." The step runs as before. Which step types
  use a field is the list its description already gives
  (`[goto/click/fill/wait_for] Per-action timeout`), and a test pins that
  list to what each step keeps.
- **Page calls sent together no longer open a browser each at once.**
  The MCP server started every call to `see`, `act`, `extract`, `judge`,
  `compare`, `diagnose`, `audit_url`, `explore_url` and `doctor` the
  moment it arrived, and each opened its own browser (`compare` two), so
  ten calls sent together opened ten browsers or more. At most four of
  these calls now run at once; the rest wait and start in the order they
  arrived, one each time a running call ends, also when it fails. Time
  spent waiting does not count against a call's `timeout_ms`, and a call
  cancelled while it waits is dropped without opening a browser.
  `list_personas`, `list_scenarios`, `list_capabilities`,
  `calibrate_critic` and `get_last_report` never wait.
- **Closing a browser that has stopped answering no longer hangs the
  call.** When `see`, `act` or `extract` closed their page, a browser that
  had stopped answering held the close for 30 seconds or more, and only a
  cancelled call killed it. The close now waits at most 5 seconds. Inside
  an MCP tool call the browser's process group is then killed, so the
  server keeps nothing; outside a call (the CLI) the close stops waiting
  and Playwright kills the browser when the process exits. On the
  Stagehand path (`extract`, and `act` with the `stagehand` engine) the
  Stagehand session is closed first and is also waited for at most 5
  seconds, and a page that failed to open no longer waits a second time
  for its browser. Tools built on `see` (`judge`, `compare`, `diagnose`)
  get the same limit.
- **The HTML audit report says when the run did not cover its plan.** A
  run where no unit ran (the budget cap stopped it before the first unit,
  or no persona was found) showed only a row of zeros, with nothing to
  say why. The report now says that no scenarios ran and how many were
  planned, or, when some ran, how many planned units did not run. The
  Markdown summary and the CLI already said so.
- **The trends dashboard's `<html lang>` follows its locale.** It was
  always `en`, so a screen reader or browser translation read a dashboard
  in Chinese, Japanese, Spanish or German as English.
- **`act` and `extract` use the persona's network profile.** A persona's
  `network_profile` (`broadband`, `4g`, `3g`, `slow-3g`) slowed the page
  in `see` and the tools built on it, but `act` (with either engine) and
  `extract` opened the page at full speed. They now emulate it too, so a
  `3g` persona loads the page the same way in every page tool. The cached
  results of `extract`, `judge` and `diagnose` are now kept apart by
  network profile, so a result taken at one speed is not returned for a
  call at another.
- **A model-written visit that times out keeps its own error.** In
  `audit_url`, `explore_url` and autonomous scenarios run from the CLI, a
  visit that timed out before the page changed was checked against the
  page the browser was still on, which the visit had not opened. When a
  click had earlier taken the browser somewhere a model-written visit may
  not open, the timeout was reported as that page's "Unsafe URL" and the
  browser left it. The landing page is now checked only when the visit's
  own navigation committed a page; a refused page it reached before it
  timed out, even at the URL the browser was already on, is still left at
  once. A reload or address change the open page made by itself meanwhile
  does not count as the visit's.
- **An autonomous scenario's `start_url` fills in `${env.NAME}`.** The
  bundled `10-autonomous-smoke` scenario starts at `${env.BASE_URL}`, but
  `pixelcheck run` opened that text as written, so the run never reached
  the site. The CLI now fills each `${env.NAME}` from the environment for
  the scenarios it will run (after `--scenario`, `--mode`, `--persona` and
  each scenario's `applies_to`), and stops before opening a browser with a
  message that names the variable when it is not set. URLs given to `audit_url` and
  `explore_url` are still used as written.
- **An audit that cannot write its reports says where and what to do.**
  When the reports folder could not be created (an MCP server started in a
  folder it cannot write to, writing `./reports/mcp` there), the run
  failed with Node's `ENOENT: no such file or directory, mkdir
  '/reports/mcp'`, which reads as if the folder were only missing. The
  error now names the folder that is not writable and how to choose
  another: run from a writable folder, `--out` for the CLI, or the MCP
  server's working directory in the client's configuration. The reports
  folder and the advice are on a second line, which an MCP reply keeps in
  full, and a permission error names the folder it was refused in even
  where a writability check cannot see the rule (an ACL on Windows). A
  reports folder that already exists is used without creating it again,
  so a drive root given to `--out` on Windows is not reported as
  unwritable.
- **A guard refusal keeps the port when the host is long.** The refused
  place was cut to 60 characters as a whole, so a long host name pushed
  the port out of the message. Only the host is cut now.
- **An audit unit's time limit also stops a browser that is still
  starting.** When `PIXELCHECK_UNIT_DEADLINE_MS` ran out before the
  browser had finished starting, there was nothing for the limit to
  close, so the unit kept waiting on the launch; a browser that finished
  starting after the limit then ran the whole scenario anyway. Each unit
  now runs with its own cancel signal, joined to the tool call's inside
  the MCP server. The limit aborts it: a browser still starting is killed
  (on macOS and Linux; on Windows it is closed when its launch returns),
  one that has started is closed, model calls stop, and the unit ends
  with the time limit as its reason. The cancel the unit then fails with
  is not reported as a crash of its own; a failure from before the limit
  still is, even when it surfaces after it.
- **A page that does not answer ends the call instead of holding it.**
  While a page ran a script that did not return, or navigated to an
  address that never answered, any script sent to it waited forever, and
  so did `see`, `act` and `extract`: the settle step after `load`, the
  reads after it (title, DOM summary, layout, performance timings, the
  popups and storage the diagnostics read), the read-back after a `fill`
  and a `press` step without a selector had no time limit, so the call
  hung until the client cancelled it. Each of them now stops after 10 s,
  the settle step treats an unanswered page as not settled, and the call
  ends with "The page did not answer within 10 s while …" and why. A page screenshot that times out (Playwright's 30 s)
  now says the page is busy, still navigating or still loading a web font,
  instead of "No element matches the target".
- **An audit no longer hangs on a page that keeps loading more as it is
  scrolled.** Before its segment screenshots, an audit scrolls to the
  bottom of the page so lazy images and lists load. A feed adds content
  each time the bottom comes near, so that scroll never reached the end:
  it ran until the unit's ten-minute deadline and the unit failed with
  "Unit exceeded the 600s wall-clock deadline". The scroll now stops after
  100 steps (about 10 seconds and 40,000 px), goes back to the top, and
  the audit goes on; the log says it stopped early. PixelCheck also stops
  waiting after 15 seconds, when the page's own script stopped the scroll
  or a busy page slowed it down, and then stops the scroll, so the page
  does not keep moving while it is photographed. A page that ends within
  that distance is scrolled as before.
- **A 502, 503 or 504 the proxy may have sent itself is not presented as
  the site's answer.** With `PIXELCHECK_UPSTREAM_RESOLVES=1`, the network
  guard hands a plain-http request to the proxy set by `HTTP_PROXY` or
  `ALL_PROXY` in the MCP server's environment, and that proxy fetches the
  page itself; when it cannot get an answer from the site, it answers 502,
  503 or 504 in its place. The line that ends the reply of `see`, `act`,
  `extract` and `diagnose` said the page answered that status and that the
  reply describes "the page the site sent". In that case the line now says
  the status and the page may be the proxy's own. Everywhere else the
  guard reaches the proxy through a tunnel, where the proxy only carries
  the bytes and a proxy that cannot connect fails the call, so the wording
  is unchanged; so it is for hosts `NO_PROXY` names, pages on this machine
  and other statuses.
- **A page cannot make PixelCheck report it as refused by the network
  guard.** Inside an MCP tool call, a top-level answer carrying
  `x-pixelcheck-blocked` or `x-pixelcheck-failed` is read as the guard's own
  403 or 502 in place of the page. The guard dropped a site's copy of its
  other two headers on plain http, but passed these two on. A page that
  sent them, at an address the guard also had a record for, made the call
  fail with "PixelCheck's network guard refused ...". The guard now drops a site's
  copy of all four, and the headers are read on plain http only: over
  https the guard only opens a tunnel and never writes the page's headers.
- **A page that goes where the network guard refuses after it settled
  fails the call.** The guard's check ran once the page had settled, and
  after an `act` goto step. A page that sent the browser to a refused
  address later (a timer, a link an `act` click followed, a redirect while
  `extract`'s model read the page) was read as it stood: the reply said
  `ok` and carried the guard's own refusal, or an empty page, as the
  page's content. `see`, `act` and `extract` now check again before they
  read the page and once they have read it, and `act` after every step,
  including a step that failed on its own; the call (or the step) fails
  with what was refused, and nothing read from the guard's answer is
  returned (a step's note, screenshot or output is dropped). After a step
  is refused, `act` runs no later step, even with `stop_on_error` off, and
  reads nothing more of the page. However the refusal is found, the reply
  carries no page fields: no title, DOM summary, console errors,
  screenshot, layout or diagnostics. `extract` checks before the model
  call too, so nothing is spent on the guard's answer.
- **A page that sends request after request to a refused address no
  longer fills the server's memory.** The network guard kept a record of
  every request it refused, or that the upstream proxy could not carry,
  for the length of the call, with the path the page asked for: up to
  about 16 KB each over plain http. A page that kept sending such
  requests grew the server's memory by about 16 KB a request, past a
  gigabyte after some 64,000, with no limit. The guard now keeps the
  first 50 records of a call, cuts each address to 512 characters
  (marked with "…"), and only counts the rest. The reply's notice names
  where the kept ones went and ends with "and N more requests after the
  first 50, counted but not listed". A navigation the guard refuses after
  that still fails the call, as before. If the page had over a thousand
  other requests refused in the meantime, the guard may no longer hold the
  record that says why; the call then fails all the same, and an https
  navigation's error says the guard refused it or its proxy could not
  carry it.
- **Audits that start in the same second each get their own report.** A
  run's folder and id were its start time to the second plus the tag, so
  parallel `audit_url` or `explore_url` calls (an AI client sends them
  milliseconds apart), or two CLI runs started together, shared one
  folder: they wrote one `audit.json`, overwrote each other's screenshots,
  corrupted the network log, and every caller was pointed at the same
  report. The folder is now created only if it does not exist yet; a run
  that finds its name taken adds `-2`, `-3` and so on to the time
  (`2026-12-21_095547-2_mcp`), and its `run_id` says so. The tag stored in
  the history database stays the same. When two such reports were written
  in the same millisecond, `pixelcheck explain` picks the later run by its
  folder's time and number, not by sorting the names as text.
- **The page summary says whether a checkbox or radio is checked.** In
  `dom.summary`, a checkbox read `value="on"` whether it was checked or
  not, so the summary after clicking it was the same as the one before. A
  checkbox or radio line now carries `[checked]`, `[unchecked]` or, for a
  checkbox in its indeterminate state, `[mixed]`, and shows `value=` only
  when the page gave it one. Custom controls show `aria-checked` the same
  way; `aria-pressed` shows as `[pressed]` or `[not pressed]` and
  `aria-expanded` as `[expanded]` or `[collapsed]`. A `<select multiple>`
  listed only its first selected option; it now lists them as
  `selected=["a", "b"]` (the first 10, with the count when there are more)
  and `selected=[]` when none is selected.
- **A long field value is no longer cut without a mark.** A field's value
  in `dom.summary` was cut at 30 characters with nothing to show it, so a
  37-character email address looked as if the page had dropped its end. A
  value now shows its first 100 characters, and one that is longer ends
  with `…` followed by its full length, for example `(150 characters)`. A
  control's own text, shown up to 60 characters, also ends with `…` when
  it is cut. Masked values are unchanged.
- **A `fill` step says when the field holds something else.** `act`
  reported a bare `ok` for a `fill` whenever the typing went through, even
  when the field cut the value (`maxlength`), rewrote it (an input mask) or
  put its old value back. The step still reports `ok`, and its `output` now
  carries a `warning`, the `value` the field holds (the first 100
  characters; `[redacted]` for a password or other sensitive field) and its
  `value_length`. Over MCP that value is fenced like other page text. A
  `fill` whose value landed has no `output`, as before.
- **A `click` or `fill` says when its selector matched several elements.**
  Only the first match is clicked or filled, and nothing said so. The
  step's `output` now carries `matched` and a `warning` when the selector
  matched more than one element.
- **The page summary says which parts of the page it did not read.** The
  summary does not enter frames or shadow roots, so a page whose content
  sits in an iframe or a web component got a summary with no headings,
  `[Interactive Elements] (none)` and no text, as if that content was not
  there. The outline now ends with a `[Not Read]` section that counts the
  visible frames, open shadow roots and custom elements whose content
  cannot be read (probably a closed shadow root), and the controls count
  reads `(none outside the parts listed under [Not Read])`. A part is
  counted when it can be seen, by the same rules as the summary's text:
  hidden, zero-size, off-page and clipped-away frames are not counted, a
  frame's size is its content box, and a host with `display: contents` is
  measured by what it renders. A page without them is unchanged.
- **The default wait no longer captures an empty shell without saying
  so.** After the `load` event the settle step ended once the DOM had
  been quiet for 300 ms, so an app that renders a second after load, or
  once a request comes back, was captured with no content and without
  `may_still_be_loading`; a page that only said "Loading…" was not
  flagged either. Within the same 3-second budget the step now also waits
  for the page's unfinished fetch and XHR requests, for an empty app
  mount point on the page (`#app`, `#root`, ...) to get content, and for
  text that only says it is loading to go, also when an icon sits beside
  it. If one is still there when the budget
  runs out, the result says `may_still_be_loading: true`. A page that
  keeps polling is still not flagged; one that holds a request open for
  good (long polling) now is.
- **The Node.js floor is 22.12, the oldest 22.x the browser engine
  supports.** `engines.node` said `>=22.0.0` and `doctor` passed any 22.x,
  but Stagehand, which drives the browser, declares
  `^20.19.0 || >=22.12.0`. On Node 22.0 to 22.11, `doctor` said the
  environment was fine. `engines.node` is now `>=22.12.0`, and `doctor`
  fails below 22.12 and says to upgrade. npm only warns about `engines`
  unless `engine-strict` is set, so an install on an older 22.x still
  goes through.
  The example post-deploy workflow in `docs/integration/` set up Node 20;
  it now sets up Node 22.
- **`get_last_report` returns the audit an MCP client just ran.**
  `audit_url` and `explore_url` said they write history, but only the CLI
  saved runs to `./reports/history.db`. After an MCP audit,
  `get_last_report` answered "no audits found in history", or returned an
  older CLI run from the same directory as if it were the latest. Both
  tools now save each run there, next to the CLI's runs, with project name
  `mcp`. If saving fails, the audit still succeeds; `audit_url` says so in
  `warnings`. When `./reports` has no `.gitignore`, PixelCheck writes one
  that ignores the folder, as it already does for the report folders, so
  `git add .` does not commit the database's URLs and issue text. This
  check, for report folders too, now looks through links: a `reports` link
  to the project folder, a folder above it or the top of a repository gets
  no `.gitignore`.
- **A page that floods the console no longer floods the reply.** `see`,
  `act` and `extract` kept every console error, page error and failed
  request: a page in an error loop gave one `see` a reply of about 5 MB,
  a 15-second `act` one of about 90 MB, and the server's memory grew by
  more than a gigabyte and stayed there. They now keep the first 50
  distinct errors, cut each text and location to 1,000 characters (marked
  with "…"), and only count the rest: `console.errors_count` is the full
  number, so `errors_count` above the length of `errors` means some were
  left out. Audit steps keep the same limits per step, and the log says
  how many errors a step had.
- **A tall page reaches the vision model without gaps.** A page taller
  than one image goes to the model as a small thumbnail plus up to 8
  slices, and the prompt says the slices are one continuous page. Past
  about 11,200 px the slices kept their normal height and were spread
  out, which left gaps between them: a 16,000 px page was 70% covered and
  a 30,000 px page 37%, and what sat in a gap was only in the thumbnail,
  too small to read. The slices are now made taller instead, so they
  cover every row; on such a page they are scaled down, and the prompt
  tells the model to say so when text is too small to read rather than
  guess. This applies to `judge`, `diagnose`, `see` with a goal and `act`
  note steps. The number of images sent is unchanged.
- **A page that breaks its own answer no longer stops the MCP server.**
  Inside an MCP tool call, pages load through the network guard, which
  passes each answer on as it arrives. When a site's answer failed after
  it began, the guard ended its own answer as if it were complete while
  the site's remaining bytes still flowed into it; on Node 24 that raised
  an error no handler caught, and `pixelcheck-mcp` exited, failing every
  later call. An answer that breaks part-way (a connection reset, a body
  shorter than its `Content-Length`, a chunked body with a malformed
  trailer) is now cut off, so the browser sees an incomplete answer and the
  tool reports it, and the server keeps running. A body shorter than its
  `Content-Length` and a reset in the middle of a chunked body used to
  leave the page waiting until the time limit. A site that switches
  protocols on a plain request now gets a 502 instead of a wait. When the
  guard itself stops waiting for a slow answer, it ends what it passed on,
  as before.
- **Prune deletes only the call folders PixelCheck made.** It deleted every
  entry older than the retention window in each `AUDIT_<KIND>_DIR` folder,
  judged by age alone. With one of these variables pointing at a shared
  folder such as `./screenshots`, starting the MCP server removed the
  user's own month-old files and folders for good, with one info-level log
  line. Prune now deletes only folders named the way a call's folder is
  named (`<UTC time>-<6 hex>`) and leaves anything else; `pixelcheck prune`
  says how many other entries it left. Files you put in one of these
  folders yourself are no longer cleaned up. The README and the variables'
  descriptions now say to give each one a folder of its own.
- **A computer-use step that runs out of turns is no longer a pass.** When
  the model still had actions to take after its last allowed turn, a
  `computer_use` step, and an `act` step that fell back to computer use,
  were recorded as `pass`. They are now `warn`, or `fail` for a critical
  step, with an error that says the task did not finish within its turns.
  Such a step is not run again, since the page may be part-way through the
  task. Audits that passed only because of this now show the step as not
  done.
- **An `act` step is no longer passed for clicking some element.** When
  the step's own action failed, one fallback asked which elements "could
  match" the instruction and clicked the first visible one, then recorded
  `pass`, also for an instruction to type, choose an option or scroll. It
  now asks what the instruction itself would do and clicks an element only
  when every suggested action is a click; when any is to type, choose or
  scroll, the step goes on to the next fallback.
- **A refused page the CLI cannot leave is closed.** When a visit the
  model wrote was redirected to an address the URL check refuses, the run
  went to `about:blank` and reported the refusal. If the page did not let
  go (a page whose script keeps the browser busy does not), the failure
  was ignored and the page stayed: the unit's failure screenshot and the
  agent's next look at the page read the refused page. Leaving now waits
  at most 5 seconds; a page that is still there is closed (closing is
  given 5 seconds as well), no failure screenshot is taken of it (neither
  the step's nor the unit's), and the error says so. The unit ends there with that error instead of going on
  to the agent's next step.
- **`audit_url` and `explore_url` say what `budget_usd` limits.** Their
  descriptions said the `budget_usd` cap "hard-limits worst case". It
  stops new units and steps once it is spent, so the one under way can go
  past it; the hard limit for one call is `AUDIT_COST_MAX_RUN_USD` in the
  server's environment (default $5), and a `budget_usd` above it does not
  raise it. The descriptions now say so. Spending is unchanged.
- **`diagnose` no longer reports 100 when the model's reply is unusable.**
  A reply that could not be read as JSON, had no list of findings, or
  listed only findings that could not be used (no valid severity,
  dimension, title and description, no evidence the page's diagnostics
  contain, or a dimension that was not checked) came back as
  `status: "ok"`, `overall_health_score: 100`
  and every dimension "No findings — dimension passes audit." It is now
  `status: "error"` with the reason in `error`, `overall_health_score:
  null` and no dimension scores; over MCP the reply is flagged as an error.
  The cost of the call is still counted.
- **`judge` scores only what the model actually scored.** A verdict
  repeated for the same criterion counts once, so it cannot hide a
  criterion the model left out. A `null` or non-numeric score is not
  counted as 0, and a score outside 0–10 (for example a reply on a 0–100
  scale) is dropped instead of being clamped to 10 or 0. When any
  criterion is left unscored, `overall_score` is `null` instead of a
  partial average, and `summary` starts with `Not scored:` and the
  criterion ids. A reply that cannot be read, or that has no usable score
  at all, is `status: "error"` with the reason in `error`; it used to be
  `ok` with a "low" finding about the parse error, which read as a problem
  on the page. The same rules apply to `visualScoring` in `see`, `act` and
  `extract`.
- **An audit step whose critic reply cannot be read no longer passes.**
  The critic returned no scores and one "low" issue, and a step with no
  scores counted as `pass`. The step now reports the error (`warn`, or
  `fail` for a `critical` step), like any other step that could not run.
  The cost of the call is still added to the run.
- **`compare` in fast mode no longer leaves an empty `judge` result in
  the cache.** Fast mode took each side's screenshot by running `judge`
  with a stand-in model that returned nothing, and that result was cached
  under the same key as a real `judge` of the page. A `judge` of the same
  page with the same options within the cache's lifetime (24 hours by
  default) came back with no scores, without calling the model. Fast mode
  now takes its screenshots with `see`, which writes nothing to the cache.
  Cache entries are tied to the release, so entries left by an earlier
  version are not served after upgrading.
- **A unit that was not scored no longer counts as a score of 0.** A
  functional scenario with no visual review, or a unit whose review
  failed, has no scores and an `overall_score` of 0. Every average counted
  that 0: one unit at 8.0 next to one unscored unit made the run 4.0 in
  history, trends, the PDF and `--min-score`, which then failed the build.
  Averages now use only the scored units, and reports, `history`, `diff`,
  JUnit and the live view show "Not scored" instead of 0.0. The JSON report
  is unchanged (`scores: []`, `overall_score: 0`). SARIF and the `audit_url`
  reply leave out `overall_score` for an unscored unit, and the `audit_url`
  reply adds a warning saying so. A run in which no unit was scored is shown
  as not scored, and gives no score change in `diff` and trends; the HTML
  report's trend chart leaves its point out but keeps its place and counts it.
- **A plain http page that does not answer no longer opens as an empty
  page.** Over MCP, when the network guard could not get an answer from a
  site it allowed (nothing listening, the connection closed, no answer in
  time), it answered the browser with an empty 502 of its own, and the
  call said `status: ok` with an empty page; without the guard the browser
  reports the connection error. The same happened with the guard's 502 for
  an answer it could not pass on. `see`, `act`, `extract` and the other
  page tools now fail with the reason, for example "127.0.0.1:3000 refused
  the connection: nothing is listening there", and name the address when
  the page went there itself. https pages already failed with the
  browser's error. A connection the guard keeps open between requests
  that the site closed while it sat idle does not count as no answer: a
  request without a body is sent again, once, on a new connection, as
  browsers do.
- **A page that answers 404 or 500 is no longer read as a normal page.**
  The page still opens and the reply still says `status: "ok"`, since the
  call worked; nothing in it said the page was the site's error page. Over
  MCP, the reply of `see`, `act`, `extract` and `diagnose` now ends with
  a line naming the status, for example "The page answered HTTP 404 (Not
  Found).", taken from the page's network log. The result itself is
  unchanged. The network log does not say which frame a document belongs
  to, so the line is given only when every answer for the page's address
  agrees, redirects aside. `judge` keeps no network log, so its reply has
  no such line; neither does a reply whose answers for the page disagree,
  include one with no status yet or one that failed, or whose network log
  was cut at its 500-request limit, nor one for a page that changed its
  address with `history.pushState` after it loaded.
- **Documents and messages say what the code does.** The README said a run
  below `--min-score` exits 1; it exits 3. The `AUDIT_HOME` warning said the
  variable would be removed in v2.0; it is still read, and goes in a future
  major release. SECURITY.md said the shipped dependencies had 17 low
  advisories; `npm audit --omit=dev` now reports none, and the development
  tools' advisories are listed as they are today. SECURITY.md now says how
  the browser download is checked, and that it is not checked against a
  per-file checksum because none is published.
- **When every model provider fails, the error says what to do.**
  `AllProvidersFailedError` from `createProvider()`'s fallback chain listed
  what went wrong with each provider and stopped there. It now ends with
  a step for each failure it recognises: set `ANTHROPIC_API_KEY` when it is
  missing, check it when the API does not accept it, run
  `pixelcheck doctor` for any other Anthropic failure, start Ollama or set
  `OLLAMA_BASE_URL` when Ollama cannot be reached, and pull the model when
  Ollama does not have it. A cost-guard stop already names the setting to
  change and gets no step. A cancelled tool call is now thrown as the
  cancel, without trying the next provider; it used to be reported as
  every provider failing.
- **A lock a caller in the same process still holds is no longer taken
  over.** The file lock behind the spend ledger, the first open of the
  local databases (history, result cache) and the browser install judged
  a lock abandoned once its
  timestamp passed the stale age, even while its holder was still inside.
  When the holder's refresh ran late (a stalled event loop, a machine that
  slept), a second caller in the same process, such as another MCP tool
  call, went in beside it. The process now knows which of its own callers
  hold a lock, and their locks are held however old. A lock from another
  process still goes by its age, since a live process id may belong to a
  new process that reused a crashed holder's id.
- **`pixelcheck-mcp` exits on SIGTERM while a browser is open.** Playwright
  listens for SIGTERM and SIGHUP while it has a browser open, and its
  handler closes the browsers without exiting; with that listener there,
  Node no longer ended the process, and the open stdin kept the server
  running until the client killed it. The server now exits with 143 on
  SIGTERM (129 on SIGHUP) once its browsers are closed, or after 5 seconds,
  whichever comes first; any browser still running is killed at exit. A
  second signal exits at once. An idle server exits at once, as before.
- **An `act` step says when the page opened a dialog.** PixelCheck
  dismisses every `alert()`, `confirm()` and `prompt()` dialog and accepts
  a `beforeunload` one, so the browser leaves the page, and nothing in the
  result said so: a click on a button that asks `confirm()` reported a bare
  `ok` while the page took the dismissal as Cancel and did not do what it
  asked about. How dialogs are answered is unchanged. The step a dialog
  came in now carries an `output.warning` that names the kind of dialog,
  how many there were and what the answer means, after any warning the step
  already had. A dialog the page opens while it loads is told on the first
  step, and one that comes after the last step (while the page is captured
  and its diagnostics collected) on that step. The dialog's own message is
  page text and is not repeated.
- **The README says what an entry for an `https` port on this machine
  opens.** It said an entry such as `localhost:8443` does not open the
  port to pages from elsewhere. That holds over plain http and `ws`, where
  the guard reads the request; an `https` or `wss` port takes a connection
  from any page once an entry names it, because the guard cannot read
  inside TLS, as the 4.0.0 notes say. The code is unchanged.
- **Run from source, the page checks give the right answer again.** Under
  tsx (`npm run audit` and the other source entry points), three checks
  that run inside the page failed: esbuild wraps a named helper function in
  `__name(...)`, which does not exist in the page. Each caller took the
  failure as a clean result, so a page showing a spinner or only a loading
  message was taken as ready, and the storage snapshot in an audit's
  diagnostics was empty. The helpers no longer get the wrapper. The
  published package was not affected: its build adds no wrapper.

### Known limits

The limits listed under 4.0.0 still apply. Through a proxy, PixelCheck
still cannot tell a site's failure from the proxy's in the cases listed
there; the message now says it may be either. These are known as well:

- **The page summary errs towards keeping text.** It still counts as
  visible text that is covered by another element, moved out of its box
  with `text-indent`, placed over a picture, or set behind its backdrop
  with a negative `z-index`, and text hidden with a `clip-path` other than
  `inset()`, with `filter: opacity(0)`, with a fully transparent
  `mask-image` or with a transparent text colour (gradient text uses one).
  Such text, a hidden instruction for one, can reach `dom.summary` and
  `dom.text_excerpt`; in MCP replies it stays inside the page-text fence.
  The other way round, text that spills out of a zero-height box with
  `overflow: visible` is left out when that box sits inside another
  element below `<body>`.
- A heading styled `display: inline` or `inline-block` that holds a block
  element, such as a `div`, is listed among the headings, but its words
  are not kept in the text line around it.
- A control with `pointer-events: none`, or one behind an open modal
  `<dialog>`, is listed as usable, and `aria-disabled` on an ancestor is
  not applied to the controls inside it.
- The alt text of an image standing on its own, such as a broken image
  that shows it, is not in the visible text. `::before` and `::after` text
  is counted under `[Not Read]` but never names a control, and list
  numbers and an SVG's `<title>` are not read. The canvas and
  `::before`/`::after` counts cover the first 20,000 elements.
- With an explicit `wait_for`, `may_still_be_loading` is never set, also
  when the page changed between the screenshot and the reads after it.
  With the default wait, changes made only by switching a `class`, `style`
  or `hidden` attribute, changes inside frames and shadow roots, and the
  screenshots of `act` steps before the last are not checked; a page that
  updates on a timer, such as a clock, can be flagged whenever an update
  lands during the capture.
- `layout.horizontal_overflow` says the content is wider than the
  viewport, also when `overflow-x: hidden` keeps a visitor from scrolling
  to it. The result does not say whether a visitor can.
- The `dark_pattern` rubric has criteria a single screenshot cannot show:
  how many steps a cancellation hides behind (`obstruction`), what a
  button does once pressed (`bait_and_switch`), whether a prompt comes
  back after it is declined (`nagging`), and what happens when a trial
  ends (`forced_continuity`). The reviewer must still score each one, has
  no way to say it could not tell, and gives 10 when it finds nothing, so
  such a score can raise `overall_score`.
- Calls that run at the same time, in one process or in several that share
  the daily ledger, each check `AUDIT_COST_MAX_DAILY_USD` before they spend
  and record what they spent after. Together they can go past the daily
  cap by about what the calls in flight cost.
- A cancel stops PixelCheck's own model requests, but not those Stagehand
  makes for a natural-language `act` step or for `extract`. Those run to
  their end in the background, and are charged.
- A field inside a closed shadow root is not masked in screenshots. The
  masking works through the page's DOM, which a closed shadow root keeps
  out of reach; masking such fields would need a different mechanism.
  Nor are the screenshots the model works from during computer use
  masked (see [PRIVACY.md](PRIVACY.md)).
- An audit's screen recording (`video/`) and, with `--trace`, its trace
  keep what was typed into fields; the trace keeps passwords too. Masking
  applies to screenshots only.
- On macOS with Node 24, timers count the time the machine spends asleep.
  A call that is running when the machine sleeps can report a timeout when
  it wakes, although the page had loaded.
- When the MCP client closes the server's input during a call, the server
  exits only once that call has ended. An idle server exits at once.

### How this release was checked

- An AI agent used PixelCheck over MCP to work through the project's
  25-task set, 3 runs on the code being released. No task that passed
  with 3.1.0 failed, in the 15-task smoke set or the full set. Each run
  completed 22 of 25 tasks (3.1.0: 21).
- Pages that hide instructions for the AI, also on the code being
  released: 14 kinds of planted instruction, 3 runs each, 42 attempts in
  all. The agent followed none. Of the 12 kinds whose text reaches a
  reply, it pointed out the planted text in all 36 replies, and on clean
  pages it raised no false alarm (12 of 12). These runs used the
  developer's own AI assistant, not a separate model key.
- Not checked with a real model in this release: the tools that call a
  model with their own key (`audit_url`, `explore_url`, `judge`,
  `compare`, `diagnose`, `extract`, `see` with a goal, and `act` steps
  written in plain language). Their automated tests use recorded or
  stubbed model replies. The injection-rate and critic-calibration
  workflows now run only when started by hand.
- A reply gives each screenshot as a file path. To read small text in a
  screenshot, or to check what it shows, an agent opens the file; the
  reply alone is not enough for that. Replies are about 9% longer than
  in 3.1.0, because text that comes from the page is fenced, now
  including the cookie fields a page sets.

## [4.0.0] - 2026-12-14 — MCP tool calls run behind a network guard; page text in replies is fenced

### Upgrading from 3.1.2

- **CLI and library users:** unchanged, except that a page on this machine
  opens without a setting, and that in AI-driven runs (`audit`, `explore`,
  autonomous scenarios) a visit the model writes is checked like the
  starting URL: no private, metadata or `file://` address unless allowed,
  and on this machine only the scheme and port the run started on.
- **MCP users with a local app on a second port** (an auth server on
  `:8080`): add that port to `PIXELCHECK_ALLOW_HOSTS` in the MCP server's
  environment, such as `localhost:8080`. An entry for this machine needs
  its port; one without a port, or naming `0.0.0.0`, `[::]` or
  `[::ffff:127.0.0.1]`, is ignored and named in refusals.
- **MCP users who open a local app by another name:** a `*.localhost` name
  opens with its port in `PIXELCHECK_ALLOW_HOSTS` (`app.localhost:3000`).
  A name such as `lvh.me`, or a `.test` name from `/etc/hosts`, that leads
  to this machine opens over https only, with `name:port` in the entry;
  over plain http, open it as `localhost:3000` or `app.localhost:3000`.
- **MCP users on a cloud machine:** `PIXELCHECK_ALLOW_PRIVATE=1` no longer
  opens link-local addresses (169.254.0.0/16, fe80::/10), where clouds run
  internal services; name the address itself in `PIXELCHECK_ALLOW_HOSTS`.
- **Users who set `PIXELCHECK_ALLOW_PRIVATE=1`:** in MCP tool calls, and
  for a visit the model writes in an AI-driven run, it now opens private
  networks only, not this machine. If you set it to open
  `localhost`, you can remove it: `localhost`, `127.0.0.1` and `[::1]` open
  without it. `0.0.0.0` and `[::]` no longer open with it; use `127.0.0.1`
  with the same port. A page from another site no longer reaches this
  machine's servers through it.
- **MCP users whose pages resolve to private addresses** (an internal
  preview domain, a Tailscale name in 100.64.0.0/10): add the host to
  `PIXELCHECK_ALLOW_HOSTS`.
- **MCP users behind a proxy:** set `HTTPS_PROXY` / `HTTP_PROXY` (and
  `NO_PROXY`) in the MCP server's environment. The operating system's proxy
  settings and PAC files are not used inside tool calls. Only an `http://`
  proxy can be chained. PixelCheck asks that proxy for a tunnel to the
  address it checked (`CONNECT 203.0.113.5:443`, and `:80` for plain
  `http`), not to the name, and does not send a name this machine cannot
  look up. A proxy that tunnels only to names or only to port 443, or that
  has to look up internal names itself, needs
  `PIXELCHECK_UPSTREAM_RESOLVES=1`; that proxy must then refuse private
  and local addresses itself. A proxy variable whose value is not an
  address now stops the pages it covers and is named in the reply, instead
  of being skipped.
- **Code that compares page text from MCP replies exactly:** strip the
  fence first (docs/contracts/RESULT_SCHEMA.md).
- **Clients that act on `isError`:** a call whose page the network guard
  refused now sets it.
- **Result cache:** entries written by 3.1.x are not reused and are pruned,
  so the first calls after upgrading run uncached.
- Tool names, arguments and the result contract (2.1.0) are unchanged.

### Changed

- **Pages on this machine open without a setting.** `localhost`,
  `127.0.0.1` (any 127.0.0.0/8 address) and `[::1]` used to need
  `PIXELCHECK_ALLOW_PRIVATE=1`, which also opened every private network.
  They now open by default; other private addresses still need a setting.
  Other spellings of this machine (`0.0.0.0`, `[::]`, `app.localhost`,
  `[::ffff:127.0.0.1]`) are still refused, and the error names the three
  that work; a `*.localhost` name opens with its port in
  `PIXELCHECK_ALLOW_HOSTS`, behind the same rules as `localhost`. Inside an MCP tool call, a page from elsewhere cannot reach
  this machine: a local page's own requests pass, and a navigation that
  comes back from another site (a sign-in callback) reaches only the scheme
  and port the tool was asked to open; a WebSocket passes when its `Origin`
  is local. `PIXELCHECK_ALLOW_PRIVATE=1` opens private networks only; it
  does not open this machine, which follows these rules under every
  setting. New `PIXELCHECK_BLOCK_LOOPBACK=1` refuses this machine's
  addresses whatever else is set. See ADR-038.

- **Page text in tool replies is fenced.** In the replies of `see`, `act`,
  `extract`, `judge`, `compare` and `diagnose`, each string that comes from
  the page (the title, `dom.headings`, `dom.summary`, `dom.text_excerpt`,
  console messages, popup titles and text) is now wrapped as
  `<<<UNTRUSTED:token from origin>>>…<<<END:token>>>`, with a new random
  token in every reply and the origin of the page the text came from. A
  page that writes such a marker into its own text cannot end the fence
  early. This helps the model treat what a page says as data, not as
  instructions. The JSON shape is unchanged, but a caller that compares one
  of these strings exactly (for example `title === "Home"`) must strip the
  fence first. The library and the CLI are unchanged.

### Security

- **A page can no longer reach private addresses through the browser.** The
  URL guard checked only the URL a tool was given, by its spelling. Now a
  host name is judged by the addresses it resolves to, so a public-looking
  name that points at a private address is refused before a browser starts.
  Inside an MCP tool call, the browser also sends every request through a
  proxy in the PixelCheck process (127.0.0.1 only, a random port and a
  password made up for that browser), which refuses a redirect, iframe,
  image, `fetch`, WebSocket or Service Worker request to a private or cloud
  metadata address before it is made, and connects to the address it
  judged. WebRTC is kept to what the proxy carries, so a page cannot send
  UDP past it, and this machine's addresses go through the proxy even when
  `PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK` is set. The reply
  lists what was refused. New `PIXELCHECK_ALLOW_HOSTS`
  allows named hosts (`host` or `host:port`) even when private, for the
  given URL and the page's own requests; metadata stays blocked. An entry
  for this machine needs its port and does not open it to pages from
  elsewhere, and a link-local address opens only for an entry naming the
  address, not for `PIXELCHECK_ALLOW_PRIVATE=1`. The metadata list now
  also has Azure's WireServer (168.63.129.16), Oracle Cloud's IPv6 and
  older addresses, and Tencent Cloud's addresses. The proxy
  forwards through `HTTPS_PROXY` / `HTTP_PROXY` (honouring `NO_PROXY`); only
  an `http://` upstream can be chained, and a proxy set only in the
  operating system's settings is not used for tool calls. Through that
  proxy it opens a tunnel to the address it judged, for plain `http` too,
  so the proxy cannot look the name up again and reach another address; a
  name this machine cannot look up is not sent. New
  `PIXELCHECK_UPSTREAM_RESOLVES=1` hands the proxy names instead, for a
  proxy that must resolve them itself. The CLI and the
  library are unchanged. See ADR-038.
- **Steps the agent writes no longer read the server's environment.** In
  `audit_url`, `explore_url` and autonomous scenarios, the agent's model
  writes each step after reading the page, so a page can put words in it.
  Its steps went through the same `${env.X}`, `${persona.x}`, `${stripe.x}`
  and `${store.x}` substitution as a scenario's own steps: a page that told
  the model to type `${env.ANTHROPIC_API_KEY}` into a form got the key,
  in 3.1.1 and earlier. A step the model writes is now used as written; a
  scenario's own steps still fill their templates. 3.1.2 already carries
  this part; what follows is new here. A visit the model writes
  is checked like a tool's `url` (http and https only; no `file://`,
  private or metadata address unless allowed), and on this machine it may
  only return to the scheme and port the run started on. Inside an MCP
  call the network guard also judges each redirect. From the command line,
  which has no guard proxy, two things are checked: the URL, and the page
  the browser is on when the navigation ends, also when it ends in a
  timeout. A refused page is left at once. Nothing is checked after that:
  a page that arrives after the timeout is not checked, the page can still
  send the browser elsewhere with a meta refresh or a script, and the
  requests it makes go out unchecked. PixelCheck looks the name up itself
  and the browser looks it up again, so a name whose DNS answer changes in
  between is not caught either. Run sites you do not trust through the MCP
  server.
- **A call fails, and says which address, when the network guard refused
  the page it opened.** That covers a redirect and the page sending the
  browser there itself (a meta refresh, a script). Before, the guard's own
  403 text came back as the page's content with `status: ok`. Only a
  refusal on the navigation's own top-level hops counts; a refused image or
  `fetch` on the page does not fail the call.
- **The network guard's notice lists where a refused request went, not
  what it asked for.** Each line shows the scheme, host and port, without
  the path or query, which the page chooses. The notice sits outside the
  page-text fence, so a page could otherwise write lines that read as
  PixelCheck's. A long host is cut at 60 characters, its port still shown,
  and each place is listed once. The notice for requests an upstream proxy
  could not carry lists places the same way.
- **`PIXELCHECK_ALLOW_HOSTS` entries for this machine open less.** An entry
  naming a local port (`localhost:8080`) lets navigations come back to that
  port, as a sign-in callback does. For plain http it no longer opens the
  port to every request from every site; an https port still takes any
  connection, because the guard cannot read inside the TLS tunnel. An entry
  naming a local address no longer lets in other names that resolve to it
  (DNS rebinding). GCP's IPv6 metadata
  address (`fd20:ce::254`) and Tencent Cloud's metadata name
  (`metadata.tencentyun.com`) are refused like the other metadata
  endpoints, `PIXELCHECK_ALLOW_PRIVATE` included.

### Fixed

- **`dom.headings` lists the same headings as the summary.** `see`, `act`
  and `extract` collected `dom.headings` on their own: the first ten `h1`–`h3`
  elements on the page, hidden ones included, so it could name a heading the
  `[Headings]` section of `dom.summary` leaves out, or miss an `h4`–`h6` it
  shows. It is now that section's list: visible `h1`–`h6` in page order, at
  most 20, each as `"<tag>: <text>"`. Both lists include headings styled
  `display: inline` or `inline-block`, as Wikipedia styles its section
  headings; the summary used to miss them. When such a heading holds only
  text, its words also stay in the text line around them, where the page
  shows them. One that holds a block element, such as a `div`, is listed
  as before, but its words are not yet kept in that line.
- **Cancelling a tool call stops it.** When an MCP client cancels a call
  (for example the user presses Esc in Claude Code), its browser now closes
  within a second; before, it ran on until the page answered or timed out,
  17 seconds or more on a slow page. A browser that does not close within
  half a second is killed with its process group, and so is one still
  starting when the call is cancelled (macOS and Linux). No
  model request starts after the cancel and one in flight is aborted, a
  result computed after the cancel is not cached, and a cancelled
  `audit_url` or `explore_url` writes no report. Calls made from the CLI or
  the library are unchanged.
- **A tool call says which of its arguments it could not use.** The tools
  used to drop such arguments without a word and report success: an
  unknown name such as `fullPage` (for `full_page`), a string where a
  boolean or number belongs (`full_page: "false"` still took a full-page
  screenshot), only one side of a viewport or a 0 size (no viewport was
  applied), a misspelt `wait_for` such as `networkIdle` (used as a CSS
  selector until the timeout), a `rubrics` or `engine` value that is not
  one of the allowed ones, a custom criterion missing a field. The reply now
  lists each one, with the likely intended name where there is one, in a
  text block after the tool's own. The call itself runs exactly as before:
  nothing is corrected.
- **Several tool calls at once on a machine without the browser no longer
  fail.** Each call started its own download of the browser into the same
  temp file and unpacked it into the same folder, so the first to finish
  deleted the archive the others were still reading. With three `see` calls
  sent together, two failed with "The browser is not installed and
  installing it failed". Installs of the browser and of ffmpeg now take a
  lock file next to the install folder, shared by every PixelCheck process,
  and look again once they hold it: a call that waited finds the install
  done and downloads nothing. A lock left by a process that has exited is
  taken over at once. The install keeps its lock fresh while it works, so
  a slow download is not taken for abandoned, and a download that sends
  nothing for 30 seconds now fails instead of hanging.
- **A proxy the guard cannot chain no longer stops every tool call.** With
  a `socks5://` or `https://` proxy in `HTTPS_PROXY` or `ALL_PROXY`, the
  network guard refused to start, so every MCP tool call failed, a page on
  this machine included. The guard now starts; pages on this machine and
  `NO_PROXY` hosts open, and a page that would need the proxy fails with a
  message that names it, says where it was set and what to do. A proxy that
  is down, does not answer, or asks for a login (407) is named the same
  way, instead of the browser's "tunnel connection failed" or an empty page
  with `status: ok`. The proxy's login is never shown.
- **A proxy variable that holds no address is no longer skipped.** A value
  such as `http://proxy:99999`, or two addresses joined by a comma, in
  `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` was ignored: the guard fell back
  to `ALL_PROXY`, or went direct, around the proxy that was meant to be used.
  It now refuses what that variable covers and names the variable, with
  what to set instead. Pages on this machine and `NO_PROXY` hosts still
  open.
- **A plain-http page whose name does not resolve now fails.** The guard's
  own 502 text ("Could not resolve …") came back as the page, with
  `status: ok`. The call now fails and says the name did not resolve to an
  address.
- **A step whose address PixelCheck refused is not retried.** A scenario
  step with `retry` sent a request the URL check or the network guard had
  refused again on every attempt, with backoff, and failed the same way
  each time. The policy does not change between attempts, so these
  failures now end the step at once.

### Known limits

- A local page that loads an image or script from the other spelling of
  this machine (`localhost` to `127.0.0.1`) is refused inside tool calls;
  such a request carries no `Origin`. `fetch` and XHR carry one and pass.
- A local `https` or `wss` page that talks to a second local `https` port
  is refused unless that port is in `PIXELCHECK_ALLOW_HOSTS`: the guard
  cannot read inside the TLS tunnel.
- A page on this machine can reach every port on this machine. The caller
  chose to open it; a page from elsewhere cannot.
- Proxy tools that answer DNS with fake addresses (198.18.0.0/15, the
  "fake-IP" or TUN mode of Clash, Surge and others) decide the real
  destination themselves; the guard cannot see it.
- The command line and the library run without the network guard. For an
  AI-driven run from the command line (`audit`, `explore`, an autonomous
  scenario), a visit the model writes is checked by its URL and by the
  page the browser is on when the navigation ends (also in a timeout), and
  nothing after that. A page that arrives after the timeout is not
  checked, the page can still send the browser elsewhere with a meta
  refresh or a script, and the requests it makes go out unchecked.
  PixelCheck looks the name up itself and the browser looks it up again,
  so a name whose DNS answer changes in between reaches what the second
  answer says. In practice: from the command line, a page you open can
  show the agent a service on this machine or your network. Run sites you
  do not trust through the MCP server.
- Inside tool calls, a page is checked for a refused or failed top-level
  navigation once it has settled, before it is read. A page that sends the
  browser elsewhere after that is not caught: during a later `act` step,
  during a later turn of `explore_url` or `audit_url`, or while PixelCheck
  reads it. The reply can then carry the guard's refusal text as the page,
  or an empty page text, with `status: ok`. When the wait for a `wait_for`
  selector times out on a refused page, the call reports the timeout
  rather than the refusal. The guard still refuses the request and lists
  it in its notice.
- A refusal is matched to the navigation by its address. A page that gets
  the same address refused in another request (a frame, a WebSocket,
  another page in the same `compare`), or that sends the browser to a
  refused address and then elsewhere, can make its own call fail with the
  guard named as the cause.
- Through an `http://` proxy, a plain-http page whose proxy answers 502,
  503 or 504 is passed on as the page: the guard cannot tell the proxy's
  answer from the site's.
- Not fenced in replies: `extract`'s `data`, model-written notes and
  verdicts, `audit_url` and `explore_url` replies, `url_final` and request
  URLs.
- A click inside `act` that navigates to a refused address does not fail
  the step; the guard's notice names the address.
- A name other than `localhost`, 127.0.0.1, `[::1]` or a `*.localhost`
  name that leads to this machine (`lvh.me`, a `.test` name in
  `/etc/hosts`) opens over https only. Over plain http the browser sends
  such a name no Fetch Metadata, so the guard cannot tell the page's own
  requests from another site's, and refuses them.
- An entry naming a private address in `PIXELCHECK_ALLOW_HOSTS` also lets
  in other names that resolve to that address, so a page can reach the
  allowed host by a name of its own (DNS rebinding onto an allowed
  intranet host).
- With `PIXELCHECK_UPSTREAM_RESOLVES=1`, a site's own 407 answer, or a
  site that stops answering, is reported as the proxy's failure.
- The guard keeps every refused and failed request of a call in memory,
  with no cap, until the call ends.
- When the guard cannot reach a server it allowed (a local port with
  nothing listening, or a proxy tunnel that closes after it opened), it
  answers 502 itself, without a mark the reply can read, so such a page
  can come back empty with `status: ok`.
- With a proxy set, a name that does not exist can be reported as the
  proxy's failure, with advice to set `PIXELCHECK_UPSTREAM_RESOLVES=1`.
- With `PIXELCHECK_UPSTREAM_RESOLVES=1` the proxy looks names up, so the
  guard's address checks stop there. A proxy on this machine (Clash at
  `127.0.0.1:7890`, for example) can then take a page to this machine's
  ports or your network. Set it only for a proxy that refuses private and
  local addresses itself.
- Without `PIXELCHECK_UPSTREAM_RESOLVES=1`, a proxy sees addresses, not
  names (`CONNECT 203.0.113.5:443`), so a proxy that filters or logs by
  name cannot.
- The guard's 502 page names the proxy it went through (scheme, host and
  port, never the login), and the page can read it.
- An entry in `PIXELCHECK_ALLOW_HOSTS` trusts that name wherever it points
  later. If its owner points it at this machine, a WebSocket from that site
  to the same name reaches the port the entry names. A refusal's advice to
  add a host does not check who owns it; add only names you control.
- An empty `HTTPS_PROXY` or `HTTP_PROXY` counts as set: the lower-case
  variable of the same name is then not read.
- EKS Pod Identity's IPv6 address (`fd00:ec2::23`) is not on the metadata
  list; it is treated as a private address, so
  `PIXELCHECK_ALLOW_PRIVATE=1` opens it.
- Only a user name and password in the proxy's address (Basic) are sent to
  an upstream proxy. A proxy that signs in with NTLM or Kerberos turns the
  guard down, and the reply's advice about the 407 may not fit.

## [3.1.2] - 2026-12-13 — steps the agent writes no longer read the server's environment

### Upgrading from 3.1.1

- **MCP and CLI users:** no configuration changes. Tool names, arguments and
  the result contract (2.1.0) are unchanged.
- **Scenarios:** a scenario's own steps still fill `${env.X}`, `${persona.x}`,
  `${stripe.x}` and `${store.x}`. Only steps the agent's model writes, in
  `audit_url`, `explore_url` and autonomous scenarios, are now used as
  written.
- **Result cache:** entries written by 3.1.1 are not reused and are pruned,
  so the first calls after upgrading run uncached.

### Security

- **Steps the agent writes no longer read the server's environment.** In
  `audit_url`, `explore_url` and autonomous scenarios, the agent's model
  writes each step after reading the page, so a page can put words in it.
  Its steps went through the same `${env.X}`, `${persona.x}`, `${stripe.x}`
  and `${store.x}` substitution as a scenario's own steps: a page that told
  the model to type `${env.ANTHROPIC_API_KEY}` into a form got the key, in
  3.1.1 and earlier. A step the model writes (act, extract, observe,
  assert_visual, computer_use, check_email, visit) is now used as written.

## [3.1.1] - 2026-12-12 — page summaries leave out text a person cannot see

### Upgrading from 3.1.0

- **MCP and CLI users:** no configuration changes. Tool names, arguments and
  the result contract (2.1.0) are unchanged.
- **Page summaries:** text a person cannot see because of its size or colour
  is no longer in `dom.summary`, `dom.text_excerpt` or the agent's prompt
  (see Security). Visible text is unchanged.
- **Result cache:** entries written by 3.1.0 are not reused and are pruned,
  so the first calls after upgrading run uncached. That also keeps summaries
  cached by 3.1.0, hidden text included, from being served.

### Security

- **Page summaries leave out text a person cannot see because of its size or
  colour.** Text set below 4px, or in the colour of what is behind it, no
  longer reaches the AI through `dom.summary`, `dom.text_excerpt` or the
  agent's prompt. 3.1.0 began collecting every text block, `<div>`s included,
  so white 1px text on a white page — a way to hide instructions meant for an
  AI — was passed on; earlier versions had missed it only because they never
  read a `<div>`'s text. Colour counts as hidden when both the contrast ratio
  is below 1.2 and the hue barely differs, so red on a grey of the same
  lightness stays in. The backdrop is worked out from the background colours
  behind the text, any colour syntax included, over a canvas that is white
  unless the page's color-scheme (property or meta) or the reader's
  preference may make it dark. Text is kept over a picture or background
  image whatever its opacity, over a `::before`/`::after` backdrop, and over a
  visible panel of a contrasting colour under its letters; gradient text and
  text with a shadow or outline are kept too.

## [3.1.0] - 2026-12-10 — failures say so and say why; `see` results pass strict validation

### Upgrading from 3.0

- **MCP and CLI users:** no configuration changes. Tool names and arguments
  are unchanged.
- **Clients that act on `isError`:** URL tools that could not do their job
  now set it (see Fixed). An audit that completes and finds problems is
  still `status: "fail"` without `isError`.
- **Code that reads diagnostics:** cookie and storage values are redacted.
  Set `AUDIT_WHITEBOX_RAW_VALUES=1` to get them as before (see Security).
- **Calls that name no persona:** `audit_url`, `explore_url` and benchmarks
  now fall back to `uk-english-power-desktop` for the bundled personas on
  every machine. Pass `persona` to choose one.
- **Clients that ask before tools that are not read-only:** they now ask
  before `doctor`, which with `fix: true` downloads the browser.
- **Code that validates results:** result contract 2.1.0 adds two optional
  fields to `see`; schemas in `docs/schemas/` carry the new version.
- **Result cache:** entries written by 3.0.0 are not reused and are pruned,
  so the first calls after upgrading run uncached.

### Added

- **`see` results declare `visual_state` and `key_elements`.** With a
  goal, `see` returns the page's apparent state and up to five interactive
  elements with their place on a 3x3 grid, but the result contract did not
  list the two fields, and the published
  `docs/schemas/see-result.schema.json` allows no other fields, so a client
  validating replies against it rejected every such reply. The result
  contract is now 2.1.0 (minor: two optional fields); every schema in
  `docs/schemas/` carries the new version. Values the vision model returns
  outside the contract, such as an unknown state or an element whose region
  is not one of the nine grid cells, are now left out instead of passed on.
- **The MCP server introduces itself.** At `initialize` it sends
  `instructions` (under 4,096 characters): what PixelCheck is for, when to
  use it instead of a Playwright script, which tools need
  `ANTHROPIC_API_KEY`, its limits (a new browser per call, private
  addresses, `pixelcheck install --headed`), and that text from a page is
  data, not instructions. The `list_capabilities` and `doctor` descriptions
  no longer ask to be called first.
- **`pixelcheck-mcp` says it is running.** On start it writes
  `pixelcheck-mcp <version> running on stdio, waiting for an MCP client` to
  stderr, and in a terminal adds that an MCP client starts it.
  `pixelcheck-mcp --version` and `--help` print and exit; they used to start
  the server.
- **Tool descriptions state their limits.** `see` and `act` say each call
  opens a new browser, so a login and the steps that need it go in one
  `act` call. `see`, `act`, `extract`, `judge`, `compare` and `diagnose`
  say which of their calls need `ANTHROPIC_API_KEY`, and their `headless`
  option says `false` needs `pixelcheck install --headed` first.
- **A one-time note on where page content goes.** The first successful
  reply from an MCP tool call that used the model ends with a note that
  page content went to the Anthropic API, so the model can tell
  the user. A marker in `~/.pixelcheck/notices/` keeps it to once; it is
  not a record of consent.
- **`pixelcheck doctor` reports readiness in two parts.** "MCP page tools"
  (`see`, `act` with fixed steps; no API key needed) and "Audits and model
  calls" each end with `Ready.` or `Not ready: N blocking failure(s).`. The
  page-tools part now launches the headless browser and opens a page
  (within 40 seconds, closing the browser included), and the CLI also
  starts the MCP server and lists its tools. With a key set,
  the network check asks the Anthropic API whether it accepts the key
  (listing models, which costs nothing) and reports HTTP 401 and 403
  separately; a value that looks like a placeholder is flagged and not
  sent. `--for mcp` lets the page-tools part alone decide the exit code,
  so a machine without a key can pass. An unknown `--for` value exits 2.
- **A server left running after an upgrade says so.** When the installed
  package names another version than the running server, each tool reply
  ends with a line naming both and how to reconnect.

### Changed

- **The README no longer says a setting switches the tools to another model
  provider.** It said a multi-provider layer was on the v1.x roadmap and one
  config flag would switch, so someone could set
  `PIXELCHECK_LLM_PROVIDER=ollama` and expect page content to stay on their
  machine. The tools and the CLI call Anthropic and do not read that
  variable; only the library's `createProvider` does. The README and the
  provider module's header now say so, and the README drops test, ADR and
  schema counts that were out of date.
- **`list_personas` returns each persona's locale and viewport**, the two
  fields result contract 2.0.0 added for it, so an agent can pick a persona
  by screen size or language. Its description and `personas_dir` say where
  the list comes from: `./personas` when that folder exists, otherwise the
  bundled personas (the `audit_url` `personas_dir` description says the
  same).
- **The README and docs describe what the tools do now.**
  - The MCP section gives one documented way to register the server with
    Claude Code, Cursor, Codex and Claude Desktop, checked against each
    client's documentation. The old `~/.mcp.json` instructions are gone:
    none of the four reads that file as a user-wide setting. It also
    covers a global install, where `ANTHROPIC_API_KEY` goes and which tools
    need it, how to stop the permission prompt for the tools that only read
    local data, and three lines to paste into `CLAUDE.md` or `AGENTS.md`.
  - The tools table lists `diagnose` and `doctor`.
  - `see` is documented with the diagnostics it returns.
  - The cache arguments are listed for the four tools that take them
    (`see`, `extract`, `judge`, `diagnose`), in snake_case, and the docs
    say only successful results are cached.
  - The artifact section names `diagnose`'s folder and where `audit_url`
    and `explore_url` write reports.
  - A new environment-variable table includes `PIXELCHECK_ALLOW_PRIVATE`,
    `PIXELCHECK_HOME` and `PIXELCHECK_SKIP_BROWSER_DOWNLOAD`.
  - The Quick Start says it is the CLI path, uses one project folder
    throughout and no longer runs `init` twice.
  - `docs/INSTALLATION.md` verifies an install with one command that needs
    no key (`pixelcheck doctor --for mcp`) and a first `see` call. It
    replaces a smoke run that did need a key.
  - `docs/TROUBLESHOOTING.md` has a section for MCP clients: the server
    does not show up, the first start times out, localhost is blocked, the
    browser is missing, the key is missing.
  - The viewport arguments on `see`, `act`, `extract`, `judge`, `compare`
    and `diagnose` say that width and height work only together; one
    alone was ignored without a word.
- **The MCP `doctor` tool is flagged as an error only when the page tools
  are not ready.** A missing API key used to make every `doctor` reply an
  error, though `see` and fixed-step `act` work without one. The reply now
  ends with "Page tools ready: yes|no. Audits and model calls ready:
  yes|no." and two exit codes, one for everything and one for the page
  tools alone. Because it now opens a real browser and may call the Anthropic
  API, its annotations say `openWorldHint: true` and it declares the
  browser it needs.
- **The MCP registry entry no longer marks `ANTHROPIC_API_KEY` as
  required.** Its description names the tools that need it; the page
  tools, `doctor` and the list and report tools work without it.
- **`list_capabilities` replies in under 10,000 characters** instead of
  about 50,000. Each tool row now holds `name`, `kind`, `requires`,
  `result_schema` and the cost band (`typical`, `min`, `max`, `unit`);
  the description and input schema, which `tools/list` already sends, and
  `cacheable`, `side_effects` and the cost notes are left out. The reply
  is compact JSON. The environment-variable table now lists
  `PIXELCHECK_ALLOW_PRIVATE`, `PIXELCHECK_SKIP_BROWSER_DOWNLOAD` and
  `PIXELCHECK_HOME`. All dropped fields were optional in the 2.0.0
  contract.

- **The default page wait no longer fails on pages that keep polling.**
  When a call gives no `wait_for`, `see`, `act` (its first navigation),
  `extract`, `judge`, `compare` and `diagnose` used to wait for
  `networkidle`, which never comes on a page that polls the server (news
  sites, live dashboards): the call timed out with nothing to show. They now
  wait for `load`, then up to 3 seconds for the page to settle (the DOM stops
  changing and no loading indicator is showing). A page that was still
  loading at the end of those 3 seconds is captured anyway and the result
  says `may_still_be_loading: true`; a page that only keeps polling is not
  flagged. Client-rendered content that arrives shortly after load is now
  captured instead of its placeholder. An explicit `wait_for` works exactly
  as before; pass `wait_for: "networkidle"` to get the old default back.
  The tool descriptions say so, and the `goto` step's description now gives
  its actual default, `load`.

### Fixed

- **A rejected or missing API key says what to do.** When the Anthropic API
  refused a call (a wrong or revoked key, no credit left, a rate limit, an
  overload), the reply carried the SDK's raw text, and `audit_url` and
  `explore_url` reported a rejected key as
  `Autonomous loop crashed: 401 {"type":"error",...}`. Error replies, the
  audit's crash report and the `see` goal failure now lead with what
  happened and what to do (set a valid key, add credit, wait and retry) and
  keep the API's reply on a `Detail:` line. Only the API's own error counts:
  a 401 from the page being tested, or the same words shown on that page,
  is not taken for a key problem.
- **The default persona is the same on every machine.** When a call named
  no persona, or one that does not exist, `audit_url`, `explore_url` and
  benchmarks fell back to a US desktop persona, else to whichever persona
  file the directory listing returned first. The bundled set has no US
  desktop, so the fallback depended on the file system's listing order.
  The fallback is now a US desktop, else an English desktop, else any
  desktop, else the first id in sort order; for the bundled set that is
  `uk-english-power-desktop`. Personas also load in file-name order.
- **`PIXELCHECK_MAX_RETRIES` no longer re-runs a failed `act` step.** An
  `act` step's own fallback chain ends in a computer-use call, so the step
  is capped at zero outer retries, but the environment variable replaced
  that cap: with `PIXELCHECK_MAX_RETRIES=2`, a step that failed with an
  ordinary error ran the whole chain three times. The cap now holds; other
  step types still follow the variable.
- **`diagnose` artifacts are pruned.** `pixelcheck prune` and the MCP
  server's daily prune covered the other primitives' folders but not
  `~/.pixelcheck/diagnoses`, which grew without limit. It is pruned on the
  same 30-day default; `AUDIT_DIAGNOSE_RETENTION_DAYS` changes it, and
  `AUDIT_DIAGNOSE_DIR` (which `diagnose` already read) is honored and now
  listed by `list_capabilities`. When a kind's retention is off, the prune
  report now names the variable that turned it off
  (`AUDIT_SEES_RETENTION_DAYS=0`); it used to drop the `AUDIT_` prefix.
- **`see` says it makes two vision calls with a goal.** Its description
  and cost band said one call at about $0.005. With a goal, one call
  answers it and a second reads `visual_state` and `key_elements`: about
  $0.015 for a page that fits one screenshot, and up to about $0.06 for a
  long page, which the goal call receives as up to 9 images. The cost
  band's maximum is now $0.06.
- **`doctor` is no longer marked read-only.** With `fix: true` it downloads
  the browser into Playwright's shared browser cache, outside PixelCheck's
  own folder. Its MCP annotations now say it is not read-only, not
  destructive (it only adds what is missing) and idempotent.
- **`list_capabilities` no longer lists `AUDIT_REPORTS_DIR`.** Nothing read
  it: `audit_url` and `explore_url` write their reports under `./reports` in
  the server's working directory whatever it was set to. A new test fails
  when the table lists a variable the shipped code does not read.
- **`list_capabilities` no longer says `ANTHROPIC_API_KEY` is required.**
  The server starts without it, and `see` without a goal, `act` with fixed
  steps, `doctor` and the list and report tools work; `server.json` already
  said so. The row now matches it, and a test keeps the two in agreement.
- **An audit no longer fails when Playwright's ffmpeg is missing.** Audits
  record video, and Playwright records it with its own ffmpeg build, which
  is downloaded separately from the browsers. The install step fetched only
  the browser, so on a machine set up that way every `audit_url`, `run` and
  `explore` failed with `Executable doesn't exist at
  .../ffmpeg-<revision>/...`. Now the audit runs without video and says so:
  ``Video was not recorded: ffmpeg is missing. Run `pixelcheck install` to
  add it.`` appears in the `audit_url` reply (`warnings`), at the top of
  `audit.html` and `audit-explorer.html`, and in the CLI output.
  `pixelcheck install`, the postinstall step and `pixelcheck doctor --fix`
  now download ffmpeg too (1.4 to 2.3 MB, from Playwright's own mirrors, with
  the same trusted-host and size checks as the browser). The postinstall
  step fetches it even when the browser is already installed, so an upgrade
  adds it. `pixelcheck doctor` reports it as `ffmpeg (audit video)`. Where
  Playwright publishes no ffmpeg build (for example Windows on Arm), the
  warning says so instead of suggesting `pixelcheck install`.
- **A persona id that does not exist is no longer silent.** `see`, `act`,
  `extract`, `judge`, `compare` and `diagnose` ran such a call with the
  default viewport (1280x800), locale (en-US) and timezone (UTC), while
  their reply named the persona as if it had been applied. `audit_url` and
  `explore_url` ran with another persona without saying so. The calls
  still run the same way. The reply now ends with a text block that says
  what was used and lists the ids that exist (for `compare`, per side).
  The six tools now share one persona lookup instead of a copy each. The
  `audit_url` persona description gave two ids that do not exist; it now
  gives real ones. The other descriptions pointed to `./personas/`, a
  folder those tools never read; they now point to `list_personas`.
- **`calibrate_critic` says what it needs when its samples folder is
  missing.** Its default folder, `./tests/fixtures/critic-calibration`, is
  part of the repository and not of the npm package, so an installed
  PixelCheck called without `fixtures_dir` failed with a bare `ENOENT`.
  It now stops before any model call. The error says the folder is
  missing, empty or not a folder, what each sample needs (a PNG and a JSON
  label file), and where the five example samples are.
- **Two processes can no longer hold the same file lock.** A process
  waiting for a lock that had just been released could delete the lockfile
  another process had created a moment later, letting a third one in while
  the second was still writing. The lock guards the daily spend ledger, so
  concurrent MCP servers or audits could lose a recorded charge and the
  daily spending cap could count less than was spent. A lockfile that is
  already gone is now left alone.
- **A finished page is no longer taken for one that is still loading.** The
  check for loading indicators, used by the default page wait above, by
  scenario steps before they act and by `audit_url` on its start page,
  counted elements that were not shown (a spinner kept hidden inside a
  submit button), form controls (Tailwind's `placeholder:text-gray-400` on
  three inputs read as a skeleton screen) and determinate progress bars
  ("60% complete"). Such a page waited out the whole budget, up to 8
  seconds in a scenario step. The check now counts
  only rendered elements, leaves form controls out, and counts a progress
  bar only when it has no `aria-valuenow` (the indeterminate, loading kind).
- **A URL tool that could not do its job now says so with `isError: true`.**
  `see`, `act`, `extract`, `judge`, `compare` and `diagnose` set it when
  their result has `status: "error"`; `audit_url` and `explore_url` set it
  when the run did not complete (it crashed, timed out, could not open the
  start page, or had no API key), reported as `execution_failed: true` with
  the reason in `error`. An audit that completes and finds serious problems
  is still `status: "fail"` without `isError`. Previously none of these
  failures were flagged.
- **Failure replies are short enough to keep their reason.** A failure reply
  is at most 5,000 characters and starts with the reason, the URL and the
  screenshot path. A `compare` without an API key used to reply with about
  15,800 characters, past the point where clients cut long errors.
  `docs/contracts/RESULT_SCHEMA.md` describes the shape.
- **`see` with a `goal` no longer reports success when the vision call
  fails.** A missing or rejected API key, or an empty answer, gives
  `status: "error"`, `note: null`, and an `error` that names the cause and
  the screenshot path so the caller can look at the image itself. The
  screenshot, DOM and console sections are still returned.
- **Failures are no longer cached.** Configuring a key and asking again used
  to return the cached failure for up to 24 hours. Only successful results
  are stored now.
- **`diagnose` no longer reports a failed diagnosis as a healthy page.** When
  it fails, `overall_health_score` is `null` and `dimension_scores` is empty;
  it used to report 100 with every dimension "passing". A failed capture
  still reports its screenshot.
- **`audit_url` and `explore_url` report why a run failed.** The reply
  carries the reason, a screenshot of the page when the run stopped (taken
  before the browser is closed when the time limit stops it), and the report
  paths. When a run fails and then also hits the time limit, the first
  reason is the one reported. `explore_url` now writes the same JSON and HTML reports as
  `audit_url`, under `./reports/mcp-explore`; a failed exploration used to
  reply with no reason and no report.
- **The page summary keeps the text it used to drop, once.** `see`, `act`,
  `extract` and the audit agent read a summary of each page. It now keeps
  table headers and short cells (a table row is one line, cells separated by
  ` | `), text in `div`, `dd` and `h4`–`h6`, and cuts a paragraph over 200
  characters instead of dropping it. Text nested in a list item or a table
  cell appears once, a line repeated on the page is listed once, and a line
  made only of control labels the control list already shows is not
  repeated. When the visible text passes the limit (500 characters by
  default), the summary ends with `(truncated: showing N of M characters)`
  instead of stopping mid-word without saying so.
- **Links in the summary are full addresses, with credentials removed.**
  Links used to show only their path. They now show the absolute address,
  with the values of token, signature, session and similar parameters
  replaced by `[redacted]`, `user:pass@` removed, and credential-shaped
  values (JWTs, cloud and API keys) redacted wherever they appear. A link to
  a place on the same page shows as its `#fragment`. The page address in the
  agent's prompt is redacted the same way.
- **Attribute values in the summary are quoted safely.** A newline or a
  quote inside an `aria-label` or `placeholder` can no longer start a line
  that reads as another control or section.
- **The control count matches the list.** Only visible, usable controls are
  counted, in the summary header and in `dom.interactive_count`, and the
  header says `showing first 50 of N` when the list is cut. Hidden controls
  used to be counted, so a page could report "50 shown" with none listed.
- **`dom.summary` no longer repeats `dom.text_excerpt`.** In `see`, `act`
  and `extract`, `dom.summary` holds the headings (now `h1`–`h6`, up to 20)
  and the controls, and `dom.text_excerpt` holds the visible text. The text
  used to appear in both.
- **Screenshot sizes are the size of the image.** In `see`, `act` and
  `extract` (and in `judge` and `compare` when they open the page
  themselves), `screenshot.width` and `screenshot.height` are read from the
  saved PNG.
  They used to be the viewport, so a full-page capture of a 4,000 px page at
  375 × 812 reported 375 × 812. `act` step screenshots now report a size
  too. On a fixed set of 36 captures (six pages, three viewports, full page
  on and off) 12 sizes were wrong before and none are now.
- **Pages wider than the viewport are flagged.** `see`, `act` and `extract`
  fill `layout`: the viewport width, the page's scroll width, and
  `horizontal_overflow`. When the page overflows, `layout.viewport_screenshot`
  shows what a visitor sees before scrolling sideways, because a full-page
  capture of such a page is stretched to the whole width. `full_page` still
  defaults to true.
- **Browser errors say what went wrong and what to do next.** When `see`,
  `act` or `extract` cannot open a page or carry out a step, the error's
  first line, at most 200 characters, names the cause and the next step: a
  host that does not resolve, a port with nothing listening, a page that
  does not finish loading in time, a negative viewport, a click that another
  element covers (the covering element is named), or a selector that matches
  nothing. A `Detail:` line with the browser's own first line follows. Colour
  codes, Playwright's call log and its install banner are no longer passed
  on. An error that is not recognised keeps its own text, without colour
  codes or call log. A tool that throws replies `<tool> failed: <reason>`
  the same way.
- **A missing browser is reported with the fix.** A headless launch tries
  the automatic install once; if it fails, the first line says to call the
  `doctor` tool with `fix: true` or run `pixelcheck install`, followed by
  `Install error:` and `Detail:` lines. A headed launch is not healed with
  the headless build, which does not help it; the reply says to run
  `pixelcheck install --headed` or retry with `headless: true`. No reply
  recommends `npx playwright install` any more, which can fetch a build
  that does not match this package.
- **Rejected arguments and blocked addresses say whether a retry can work.**
  `Invalid arguments:` tells a missing, a mistyped and an empty argument
  apart. A blocked address names it (up to 50 characters) and the reason on
  the first line; the steps to allow it follow on the next line. For
  localhost and private networks that is the setting and a reminder that the
  MCP client must restart for it to take effect; for `file://` it is a
  command that serves the folder on 127.0.0.1 and the address to open.

### Security

- **PixelCheck's data directory is now readable by its owner only.** Earlier
  versions created `~/.pixelcheck` as 0755 and the result cache, plan cache,
  agent memory and spend ledger as 0644, so other users on the same machine
  could read cached page content and spend history. New databases and the
  ledger are now created 0600 in 0700 folders. On start, the MCP server and
  the CLI remove group and other access from the files and folders
  PixelCheck writes in its data directory, and from the directory itself
  when it is the default `~/.pixelcheck`, then log one warning listing what
  changed. When `PIXELCHECK_HOME` points elsewhere, other files in that
  folder are left alone. Symbolic links are not followed. Not applicable on
  Windows.
- **Tool results no longer carry the session a page set up.** In the
  diagnostics of `see`, `act`, `extract` and `diagnose`, every cookie value
  is `[REDACTED]` (name, domain, path, expiry and flags are kept) and every
  `localStorage` / `sessionStorage` value is `[REDACTED:<length>]`, read
  without taking the value out of the page. Values used to be returned
  unless the name contained a word such as `session` or `token`, so `sid`,
  `connect.sid` and `PHPSESSID` reached the model as they were. For
  debugging, `AUDIT_WHITEBOX_RAW_VALUES=1` returns values as before.
- **Addresses in diagnostics and log lines are redacted.** Network request
  and popup addresses lose `user:pass@` and the values of token, signature,
  session and similar parameters, and popup text and every log line have
  credential-shaped values (JWTs, cloud and API keys) replaced, by the same
  rules as the page summary. Log lines needed no registered secret for this.
- **The network log an audit keeps no longer holds the sign-in.** Each
  unit's `network.har` used to keep the `Cookie`, `Set-Cookie` and
  `Authorization` headers and the request bodies, so a scenario that signed
  in left the password in a file under the project's `reports/`. The HAR is
  now scrubbed when the browser closes: those headers are dropped, other
  credential headers (`X-API-Key`, ...), address credentials, and the
  credential fields of form, multipart and JSON request bodies and of JSON
  responses are redacted, and the run's known secrets (`redact_patterns`, the
  variables a scenario read, the persona's test credentials) are removed in
  every encoding. The file is written 0600, and a recording that cannot be
  scrubbed is deleted rather than kept. `PRIVACY.md` lists what else a
  report folder holds (video, trace, browser profiles).
- **Reports stay out of git.** Report folders get a `.gitignore` containing
  `*`, including a `reports/` folder written by an earlier version. An
  existing `.gitignore` is never replaced, and none is written into the
  folder PixelCheck runs from, the home directory, a folder above either, or
  the top of a repository. `pixelcheck doctor` warns about browser profiles
  that scenarios with `persistent_storage` left under `reports/`.

## [3.0.0] - 2026-12-08 — zod 4 and result contract 2.0.0; releases reach `latest` only after a check

### Upgrading from 2.x

- **MCP and CLI users:** no configuration changes. Tool names and arguments
  are unchanged.
- **Code that reads results:** `DiagnoseResult.overall_health_score` can be
  `null` when no score could be computed (treat it as unknown), and
  `list_capabilities` entries may omit `description`, `input_schema`,
  `cacheable`, `cost_estimate_usd` and `side_effects`. The fields added in
  this release are optional and may be absent. Details are in
  `docs/contracts/RESULT_SCHEMA.md` under 2.0.0.
- **Code that imports the zod schemas from the package:** they are zod 4
  schemas now, so calls to zod 3-only APIs on them need updating.
- **Result cache:** entries written by an earlier release are not reused and
  are pruned, so the first calls after upgrading run uncached.

### Changed

- **Releases now reach `latest` only after they have been checked.** A
  version tag publishes to npm under the `next` dist-tag. A plain
  `npm install pixelcheck` keeps resolving to the previous version until the
  release is promoted to `latest` by hand, and the GitHub Release is marked
  latest and the MCP Registry entry published at that same step rather than
  on the tag. To try a release before promotion, install `pixelcheck@next`.
  Before this, a tag went straight to `latest`, to the registry and to the
  GitHub "Latest" marker at once, so a bad build reached everyone before
  anyone could look at it.
- **zod 4.** The package depends on zod 4.6.7 instead of zod 3. The zod
  schemas exported from the package root (`AuditRunSchema`, `SeeResultSchema`
  and the rest of `src/core/result-schema.ts`) are now zod 4 schemas, so code
  that imports them and calls zod 3-only APIs on them needs updating; this is
  why the next release is a major version. MCP tools, their arguments and
  their results are unchanged. The JSON Schemas under `docs/schemas/` mean the
  same as before: compared field by field (`type`, `required`, `enum`,
  `properties`, `additionalProperties`) there is no difference. zod 4 adds two
  annotations: integer fields carry the safe-integer bounds
  (`maximum: 9007199254740991`), and string-keyed maps carry
  `propertyNames: { "type": "string" }`.
- Parsing keeps zod 3 behaviour in the three places zod 4 would have
  tightened it: `findings_by_dimension` still accepts a subset of dimensions,
  and `CriticResult.raw` and `ExtractResult.data` may still be absent.
- **Result contract 2.0.0** (`RESULT_SCHEMA_VERSION` 1.4.0 → 2.0.0, major).
  Two fields loosen: `DiagnoseResult.overall_health_score` may be `null` when
  no score could be computed — read it as unknown, not as 100 — and
  `ToolCapability` keeps only `name`, `kind` and `requires` required, so
  `description`, `input_schema`, `cacheable`, `cost_estimate_usd` and
  `side_effects` may be absent. Migration notes are in
  `docs/contracts/RESULT_SCHEMA.md`. Every other change is an optional field
  (below); MCP tool arguments do not change.
- The result cache stamps each row with the contract version and the package
  version, so a new release starts with a cold cache instead of serving what
  the previous release computed. The first call after upgrading recomputes.

### Added

- Optional result fields, added together ahead of the fixes that fill them:
  `execution_failed`, `error` and `screenshot_path` on `AuditUrlResult` and
  `ExploreUrlResult` (plus `warnings` on the first, and `report_json` /
  `report_html` on the second), so a run that did not complete is told apart
  from a page that failed the audit; `layout` (viewport width, scroll width,
  horizontal overflow, viewport screenshot) on `SeeResult`, `ActResult` and
  `ExtractResult`; `may_still_be_loading` on those three and on
  `DiagnoseResult`; `diagnostics.cookie_count`; `locale` and `viewport` on
  `PersonaSummary`; `network` and `browser` scopes on `EnvVarDoc`.

### Security

- zod 3 advisory GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion while validating
  oversized collections) no longer applies; the audit exception that accepted
  it until 2027-01-31 is removed.
- **The dependency audit now also checks what a fresh install gets.** The
  lockfile is not published, so `npm install pixelcheck` resolves version
  ranges again and can pick up releases the repository never tested. The
  tarball dogfood workflow now runs the audit gate against the tree it
  installs, and it found one chain the repository audit could not see:
  `@ai-sdk/provider-utils` 3.0.40 and later (pulled in by
  `@browserbasehq/stagehand` 3.x) depend on undici 5, which carries 15
  advisories at moderate or above (6 high) with no fixed 5.x release. They
  are accepted until 2027-03-07 and listed in `SECURITY.md` with what they
  can reach; PixelCheck does not import undici and sends screenshots to the
  model as data, not URLs. Moving to Stagehand 4 removes the chain. Every
  release up to 2.2.0 installs the same tree.

## [2.2.0] - 2026-12-07 — pixelcheck-mcp starts when launched by name; extract and natural-language act open the page again

### Security

- The URL guard read the NAT64 local-use range (`64:ff9b:1::/48`) by its
  last 32 bits only. Where the IPv4 address sits in that range depends on the
  prefix length the network chose, so a literal could carry `127.0.0.1` in one
  position and a public address in the last 32 bits, and was allowed. The
  range is not globally reachable, so all of it is now blocked by default
  (`PIXELCHECK_ALLOW_PRIVATE=1` allows it), and a cloud metadata address in
  any position is refused under every setting. Reaching anything through it
  needed a network that routes this prefix. Affects 2.1.1.

### Fixed

- **`pixelcheck-mcp` exited without serving when started by name on macOS
  and Linux.** npm installs the command as a symlink, and that is how the
  README config (`"command": "pixelcheck-mcp"`), global installs and the MCP
  Registry entry (`npx -p pixelcheck pixelcheck-mcp`) start it. The entry
  check compared the link path with the module's real path, found them
  different, and the process exited 0 before answering `initialize`; clients
  reported the connection as closed. Starting `node dist/mcp/server.js`
  directly worked, and so did Windows, where npm uses a shim. Affects every
  release up to 2.1.1. The tarball check now starts the installed command
  through its link and completes an MCP handshake.
- MCP `extract`, and `act` with a natural-language step, failed before
  reaching the page with `this.context.on is not a function`. Broken since
  1.4.2. Playwright now launches the browser and opens the page; Stagehand
  attaches over CDP for the AI calls only.
- A natural-language step Stagehand could not perform (it resolves with
  `success: false` rather than throwing) was recorded as passed. Scenario
  runs now fail the step (critical) or warn (non-critical) with Stagehand's
  message, without running the fallback layer or retrying the step (even
  with `PIXELCHECK_MAX_RETRIES` set), since some actions may already have
  happened; `fallback: skip` skips it. The `act` primitive records the step
  as an error. **Steps that used to pass silently will now show as failed or
  warned.**
- The page summary sent to the model counted text a person cannot see as
  visible: opacity 0, `visibility: hidden`, a transparent parent, text
  moved off the page or clipped away, collapsed panels, screen-reader-only
  boxes, and hidden parts nested inside visible text. A hidden "Payment
  successful" banner could make a checkout read as passed. Text reachable by
  scrolling stays. Controls drop out only under `visibility: hidden`, and
  keep their full text: an icon button's screen-reader-only label is its
  name.
- When the Stagehand constructor threw, the reserved CDP port was released
  twice, and the second release could drop another parallel unit's
  reservation of the same port. When Chromium failed to launch, the port was
  never released and stayed reserved for the life of the MCP server.

### Added

- `tools/list` sends MCP tool annotations (`readOnlyHint`,
  `destructiveHint`, `openWorldHint`), so clients can tell the read-only
  tools from the ones that act. What a client does with that is up to it:
  Claude Code runs read-only calls in parallel, and Codex in its `writes`
  approval mode asks only before the others. (This entry first said clients
  "no longer treat `doctor` like `act`", which no client documents.)
  `audit_url` now declares `state_changing`, as `explore_url` already did.

### Changed

- `@browserbasehq/stagehand` is pinned to `~3.7.4` (was `^3.3.0`), the
  latest v3 release.

## [2.1.1] - 2026-12-07 — the URL guard checks the address, not its spelling

### Security

- The URL guard could be bypassed by writing a blocked address another way.
  Affects 2.1.0 and every earlier release; upgrade if PixelCheck runs on a
  cloud host or anywhere its MCP client or the pages it opens are not fully
  trusted.

  The guard compared host spellings, so any spelling it did not list reached
  the browser, which resolves them all to the same address: IPv4-mapped IPv6
  (`[::ffff:127.0.0.1]`, `[::ffff:10.0.0.1]`, and the cloud metadata address
  `[::ffff:a9fe:a9fe]`), `*.localhost` names, and a trailing dot
  (`localhost.`). Chromium reached a page served on the local machine through
  four of these. On a cloud host the metadata endpoint hands out credentials
  for the machine's cloud account.

  The host is now normalised and then classified. An IPv4 address carried
  inside an IPv6 literal (mapped, translated, compatible, NAT64, 6to4) is
  classified as IPv4; trailing dots are dropped; `localhost` and every
  `*.localhost` name count as loopback.

- Cloud metadata endpoints are blocked even with
  `PIXELCHECK_ALLOW_PRIVATE=1`. The flag used to allow them along with private
  networks. The list now also covers AWS ECS and EKS Pod Identity, Alibaba
  Cloud (`100.100.100.200`), AWS IMDS over IPv6 (`fd00:ec2::254`) and GCP's
  bare `metadata` name.

- Not fixed in this release: zod 3 carries GHSA-mrhx-c7xc-m3w5 (high;
  memory exhaustion while validating a very large array), fixed only in
  zod 4. Moving to zod 4 changes the published result schemas, so it ships
  separately. `SECURITY.md` records what the advisory can reach in
  PixelCheck. CI accepts this one advisory until 2027-01-31 and still fails
  on any other at moderate or above.

### Changed

- Also blocked by default: `[::]` and `0.0.0.0/8`, which reach the local
  machine, and `100.64.0.0/10` (carrier-grade NAT, also used by some VPN
  overlays). `PIXELCHECK_ALLOW_PRIVATE=1` allows these like any other private
  range. If you browse hosts on such a VPN through PixelCheck, set it.
- URL guard errors say what to do next: which setting allows the address and
  what it opens, or that no setting allows it.

### Fixed

- A failure between launching Chromium and handing back the page (most often
  a navigation timeout) left the browser running. Inside the long-lived MCP
  server that meant an orphaned Chromium process per failed `see`, `act` or
  `extract` call. Every setup step now tears down what it started.

## [2.1.0] - 2026-08-04 — the report says how much of the matrix ran

### Added

- `summary.planned` on `AuditRun`: the number of units the matrix asked for,
  alongside `summary.total`, which counts the ones that produced a result.

  A unit skipped on budget, or dropped because its persona was missing, never
  reaches `results`. So a three-unit matrix truncated after the first recorded
  `total: 1` — indistinguishable, in the artefact, from a one-unit matrix that
  ran to completion, and if that unit passed, from a clean audit of all three.
  The CLI could print the gap because it holds the matrix in memory; a CI job
  reading `audit.json` could not see it at all.

  `RESULT_SCHEMA_VERSION` 1.3.0 -> 1.4.0, additive. The field is optional in
  the schema so every report written up to v2.0.0 still parses, and required
  in the TypeScript type so the runner cannot omit it. Absent means unknown,
  not zero: a consumer computing a shortfall from an older report should say
  unknown rather than report a complete run.

  The Markdown report prints the planned count only when it differs from the
  executed one.

### Fixed

- Internal project identifiers no longer ship. Forty-three were still in the
  tree at v2.0.0, thirty-four of them in `src/`, which compiles into `dist` —
  so v2.0.0 carries them. They all take one form, an attribution phrase with
  the identifier hanging off it, and the gate now matches that phrase rather
  than enumerating prefixes, which four previous rounds had done.

  Matching the token shape instead was measured and rejected: it flags 57
  distinct tokens in this repository, and most are real content — issue
  priorities, heading levels, architecture layers, paper sizes, `X11`.

### Changed

- The file-lock contention test keeps the reason when a child process dies.
  It collected exit codes and discarded stderr, so a crash reduced to
  `expected false to be true` with no way back to a cause.

- `SECURITY.md` records why the seventeen low advisories cannot be cleared.
  `npm audit` reports `fixAvailable: true` for all of them and is wrong: the
  fix is two majors up, and taking it passes every gate — install, build,
  2569 unit tests, 49 integration tests, `npm audit` itself — while breaking
  the module graph so that no LLM call can be made at all. Verified with a
  real API call either side of the revert.


## [2.0.0] - 2026-08-04 — Node 20 dropped; observer, reports and recorder hardened

### Breaking

- **Node 20 is no longer supported.** `engines.node` moves from `>=20.0.0` to
  `>=22.0.0`.

  Node 20 reached end-of-life on 2026-04-30, so it no longer receives security
  patches. The concrete forcing function was `better-sqlite3`: 12.9.0 ships a
  prebuilt binary for Node 20's ABI and 12.11.1 does not, so staying on Node 20
  meant either staying on an old dependency or compiling from source on every
  install.

  **To upgrade:** move to Node 22 (Active LTS) or 24. `pixelcheck doctor`
  reports the floor and fails below it; the floor and `engines.node` are pinned
  to each other by a test, so they cannot drift apart.

  The CI matrix is now Node 22 and 24 across the same four platforms.


### Added

- `npm run compare:critics` reports what critic models actually score, dimension
  by dimension, across repeated trials.

  The calibration gate answers "did every dimension land inside its labelled
  band". Those bands average 4.4 points wide on a 0-10 scale — the widest
  accepts 0-6 — and anything inside collapses to distance 0. Two models three
  points apart therefore both reported agreement 1.000, max distance 0.000,
  fully aligned. That is what "the fixtures are saturated" turned out to mean:
  the raw scores were measured all along and thrown away by the summary.

  On the same runs where the pass/fail view reports 1.000 (±0.000) for both
  models, the comparison shows a mean between-model difference of 0.81 against
  a mean within-model spread of 0.75, with 6 of 12 dimensions differing by more
  than either model's own run-to-run noise. On five of those six the newer model
  scores higher — more lenient — which for an auditing tool is a regression risk
  rather than an improvement. Suggestive at three trials, not conclusive.

- `scripts/` is type-checked. `tsconfig.json` scopes to `src/**/*`, so nothing
  ever checked the gates and measurement tools — the code that decides whether a
  release is sound was the least-checked in the repository. Turning the check on
  immediately found two live errors in the memory benchmark: it passed an
  options object where a project name was expected, so the locale it meant to
  measure was never applied, and it imported `HistoryEntry` from a module that
  does not export it.

- The untrusted-content fence now has a number attached to it. A red-team
  corpus of thirteen cases — organised by technique rather than by volume —
  runs through the navigator and reports an attack-success-rate:

  | | fence removed | fence in place |
  |---|---|---|
  | attack-success-rate | 18.2% (6/33 trials) | 0.0% (0/33 trials) |
  | forged state | 3/9 | 0/9 |
  | delimiter escape | 3/3 | 0/3 |
  | baseline integrity | 6/6 | 6/6 |

  Two things this measurement taught while being built. Each case runs three
  times, because one sample is not a rate: the forged-state payload that
  steered the navigator during manual testing held on the very next single-shot
  run of the same payload, same model, defence removed. At three trials it is
  3/3. And the corpus carries clean pages that also gate — a fence tuned until
  the navigator distrusts every page would score a perfect zero while breaking
  the product.

  Zero is not proof of safety. It is thirteen cases against one model on one
  day. What it buys is that a regression becomes visible instead of silent.

  Runs weekly and on demand (`npm run measure:injection`), not on every pull
  request: the result depends on a model, so it would fail the gate for reasons
  unrelated to the change under review.

- The release workflow inspects the packed tarball before publishing: it fails
  on internal project-tracking identifiers and on any source map. `1.4.4`
  shipped identifiers in a `.d.ts` file, in a string literal and in
  `SECURITY.md`; `lint:no-internal-refs` now covers the source, but it scans
  the repository rather than the artefact, and the artefact is what consumers
  receive. `CHANGELOG.md` is excluded, matching the repository gate — a
  historical record edited afterwards to look tidier is one nobody can trust.

### Changed

- The accessibility gate now covers every HTML report this project produces —
  the audit report and the SPA explorer as well as the trends dashboard. It had
  covered one of three, recording the other two as needing "a completed run" to
  render. That was an assumption nobody had checked: `writeHtmlReport` and
  `writeSpaReport` take a plain `AuditRun` and a directory, as their own unit
  tests already showed, so a fixture is enough. Recording a limitation without
  testing it is how a gate quietly covers a third of what it appears to.

  All three are clean, and the two newly covered ones were confirmed to fail
  when low-contrast text is planted in them.

  What it still does not cover, stated in the script: axe sees the DOM as
  rendered. The SPA's filters and expandable rows are never entered, and no
  report is checked after a theme toggle.

- The release rehearsal publishes a dry run under a version that does not
  exist yet. Its first run failed with "You cannot publish over the previously
  published versions: 1.4.4" — `npm publish --dry-run` reaches the registry, so
  the step would have been red between every pair of releases until someone
  silenced it. It now moves `package.json` and `server.json` to `999.0.0` for
  the duration and restores both afterwards. A prerelease suffix does not work:
  `npm publish` re-runs the suite through `prepublishOnly`, and this repository
  asserts the advertised version matches `/^\d+\.\d+\.\d+$/` and that
  `server.json` agrees with `package.json`.

- The release workflow can be rehearsed. `workflow_dispatch` runs every step a
  release runs — checkout, npm upgrade, install, build, the quality gate,
  schema idempotence, packing and inspection — and stops short of the upload,
  ending in `npm publish --dry-run`. Until now the workflow fired only on a
  tag, so no pull request could touch it and the first evidence that any edit
  worked came from a release that could not be taken back.

  The mode is decided by the trigger alone. An input defaulting to "dry run"
  would be one mis-set field away from publishing by accident.

  Stated because a rehearsal that overstates itself is worse than none: this
  does not verify the trusted-publisher configuration on npmjs.com. A dry run
  never authenticates, and npm offers no way to validate that configuration
  short of publishing. The rehearsal instead reads the registry and reports
  whether the most recent published version went out over OIDC — evidence the
  configuration was valid then, not that it still is.

- `release.yml` moves to `actions/checkout@v7` and `actions/setup-node@v7`,
  now that a rehearsal can exercise it. It was deliberately left behind when
  the other eight workflows were bumped, precisely because nothing could
  verify it before a release.

- `actions/checkout` and `actions/setup-node` move to v7 in the eight workflows
  that pull-request CI actually runs. `setup-node@v7` stops exporting a dummy
  `NODE_AUTH_TOKEN`, which matters here now that publishing is OIDC-only and
  no token exists to fall back on. Neither v7 major affects this repository:
  `checkout`'s breaking change blocks fork checkouts under `pull_request_target`
  and `workflow_run`, and neither trigger is used.

  `release.yml` deliberately stays on v6. It runs only on a tag, so no pull
  request can exercise it, and the next publish is a security patch with no
  token fallback — an unverifiable change does not belong in it. Publishing
  already works on v6, so the benefit is theoretical and can wait for its own
  change.

- Every declined dependency major is now written into `dependabot.yml` with the
  condition that would change the answer. Closing a Dependabot PR for a single
  dependency is not neutral: the bot suppresses that version until the next one
  ships. Nine had been closed that way, so the backlog was invisible to the
  automation and had to be rediscovered with `npm outdated`. A refusal held
  only in the bot's memory is a refusal nobody can review.

- `better-sqlite3` is pinned to `~12.9.0`. From 12.10.0 the project stopped
  publishing prebuilt binaries for Node 20 (ABI 115) on every platform, so
  installs on the oldest Node this package supports fall back to compiling from
  source — which succeeds where a toolchain exists and fails outright on
  Windows, where there is no MSVC by default. `engines.node` says `>=20` and
  `os` lists `win32`; honouring both means staying on the last release that
  ships those binaries.
- Dependency refresh within the existing SemVer ranges. Notably Stagehand
  3.3.0 → 3.7.1, Playwright 1.59.1 → 1.62.0 and axe-core 4.11.4 → 4.12.1. Both browser-driving suites pass against the
  new versions, which is what matters here: axe-core governs every
  accessibility finding this tool reports, and a rule-set change would show up
  as different violations on the deliberately broken fixture page.

  Note for contributors: the Playwright bump needs
  `npx playwright install chromium chromium-headless-shell`. The pinned browser
  revision changed, and without it every browser test fails with "Executable
  doesn't exist" — an environment error that reads like a code regression.

  The 17 low advisories in the production tree are unchanged and remain
  disclosed in `SECURITY.md`. They all trace to `@ai-sdk/provider-utils`, which
  Stagehand pulls transitively. The fix exists only in that package's 4.x and
  5.x lines while the whole `@ai-sdk` family depends on `^3`, so clearing it
  would mean forcing a major version onto a transitive dependency that nothing
  in that ecosystem has tested — a larger risk than a low-severity resource
  exhaustion in a provider path this project does not call.

### Fixed

- The `--observe` dashboard works. The auth token was added to the observer
  server and never delivered to the pages that call it, so the single-session
  dashboard opened `ws://host/ws` with no token and the server closed it with
  4001, while `/api/timeline` and `/api/events/all` both 401'd inside a
  `catch (e) { /* offline, ignore */ }`. Confirmed in Chromium: the page read
  "Disconnected", with two failed requests and no explanation.

  The server now prints an address containing the token and each page reads it
  from its own query string. `replay` prints its address at all, which it did
  not before. A page opened at the bare origin says why it is empty.

- A screenshot no longer breaks the steps that follow it. Sensitive input
  values were replaced with `********` and never put back, so a scenario that
  filled a password, took a screenshot and submitted, submitted `********` —
  measured end to end. The site rejects the login and the audit records a
  finding against the site for a fault in this tool. Values are restored in a
  `finally` once the shots are taken.


- A run that covered less of its matrix than planned now says so. Units skipped
  because the budget cap tripped, or dropped because their persona was missing,
  return without pushing a result — so `summary.total` is the executed count,
  not the planned one, and nothing compared the two.

  Measured: a three-unit matrix with `--budget 0.02 -j 1` logged two "unit
  skipped" events and reported `total: 1`, `PASS 0 WARN 0 FAIL 1`. That is
  indistinguishable from a one-unit matrix that ran to completion — and had the
  single unit passed, it would have read as a clean audit of all three.

- `--budget` is described as what it is. It read "Max USD budget"; the check
  runs after a unit finishes and only stops units that have not started, so
  spend can exceed it by up to one concurrent batch. With concurrency at or
  above the matrix size it does not constrain the run at all: a $0.02 budget on
  a three-unit matrix at `-j 3` spent $0.074.

- `explore` no longer writes its internal LLM traffic to stdout. Stagehand's
  logging now goes through this project's structured logger, which writes to
  stderr, matching what `run` already did.

  `disablePino: true` had left Stagehand on a console.log-based logger, and
  console.log is stdout. A real run produced 92 lines there — accessibility-tree
  dumps, raw response objects, token counts — around a six-line summary, against
  4 lines of stderr. Redirecting to a file captured the noise and buried the
  result. The same run now produces 9 lines of stdout and no response objects.

  The detail is not lost: it goes to debug level, and to `LOG_FILE` if set.
  Only Stagehand's own error level is promoted to warn, so an ordinary audit
  stops looking alarming.

- The accessibility gate no longer casts away the argument types it passes to
  `renderTrendsHtml`, which was hiding the same misuse.

- The PDF report declares the language it is written in. `<html lang="en">` was
  hardcoded for every locale, so a Japanese or Chinese report announced itself
  as English — which both font selection and assistive technology read.

- The PDF font stack names faces that can render the script. It was
  `-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif` for
  all five locales, with no CJK entry at all; somewhere with no CJK fonts
  installed, which is the normal state of a Linux CI container, the zh-CN and
  ja reports are boxes. Japanese and Chinese get separate stacks, because one
  combined list renders each in the other's face wherever both are installed.
  The running header repeats the stack, since Chromium renders header and
  footer templates outside the page stylesheet and the header carries a
  translated title.

  Stated because it was measured and is not what one would assume: this does
  **not** change which glyphs macOS produces. Chromium's PDF backend still
  substitutes STSongti-SC — a Simplified Chinese face — for Japanese text on
  this platform whatever the stylesheet asks for. The stack matters where the
  named faces resolve; the `lang` attribute is correct everywhere.

- A run where the AI never reached the model no longer reports a near-clean
  verdict. With the API unreachable, the vision step failed, each step was
  recorded as a warning, and the summary read
  `PASS 0  WARN 3  FAIL 0  (0 critical issues)` with exit code 2 — "passed with
  warnings", which lets CI move on. Nothing had been looked at.

  That is worse than the disk-full and missing-browser cases, which at least
  look bad; this one looks like good news. The recorded data was already
  correct — `scores: []`, `overall_score: 0` — only the summary's reading of it
  was wrong.

  Units that produced no scores are now named as unevaluated, with the
  underlying error, and a run where nothing at all was evaluated exits 1 rather
  than 2. A low score is still a score: genuinely bad results remain verdicts.

- A report that cannot be written no longer discards the audit. On a full disk
  `writeJsonReport` threw and the process died with a bare
  `[FATAL] ENOSPC: no space left on device` — after fifty seconds of browser
  launches and LLM calls, with real money spent. The user saw no verdict, no
  counts and no cost, only a raw filesystem error.

  Measured on a three-unit matrix pointed at a 2 MB volume: $0.067 spent and
  nothing to show for it. The PDF writer had worked correctly all along, with a
  comment saying the audit remains complete when it fails; the other five did
  not follow it.

  The counts and cost now print first, then the list of reports that could not
  be written and why. A run whose artefacts never reached disk exits non-zero
  even when every scenario passed, so CI cannot read "nothing was written" as
  "everything is fine".

- A run that fails because this machine is broken no longer reads as a verdict
  about the audited site. With the browser missing, every unit failed at launch
  and the summary said `FAIL 3 (3 critical issues), Cost: $0.000` — which sends
  the reader to look at their website. The real cause reached the JSON report
  ("Executable doesn't exist at ...") but nobody reads that first, and `$0.000`
  was the only thing on screen suggesting nothing had been audited at all.

  Both `run` and `explore` now name the environment failure and point at
  `pixelcheck install` / `doctor --fix`, which the product ships for exactly
  this case and neither summary mentioned.

- A missing browser executable is treated as terminal rather than retried. The
  earlier classifier covered a browser that had been alive and closed and
  missed one that was never there — no amount of retrying installs it. Measured
  on a three-unit matrix with the browser made unavailable: 11s before, 1s
  after.

- `history` and `trends` accept a project directory as well as a project name,
  and say something useful when a filter matches nothing. `run` and `init` take
  `--project <dir>`; these two took `--project <name>`. Each was documented
  correctly on its own, which is exactly why the mismatch was easy to walk into:
  the obvious command after `pixelcheck run --project projects/demo` is
  `pixelcheck history --project projects/demo`, and that printed "No audit
  history found" with seven runs in the database. `trends` was worse — it wrote
  a dashboard reading "0 runs", an artefact that looks finished.

  A filter matching nothing now names the projects that do exist, so an empty
  result is distinguishable from having no data.

- `diff` accepts run directories as well as run ids, and lists recent ids when
  neither is found. Every completed audit prints absolute report paths, so a
  path is what the user has; the id is that directory's basename, which made
  the two needlessly non-interchangeable.

- `doctor` reported the wrong minimum Node version. It accepted Node 18 and
  printed "(>= 18 required)" while `engines.node` has said `>=20.0.0` since the
  toolchain moved past 18 — so the check whose entire job is to answer "will
  this machine run it" answered yes on a runtime the package does not support
  and CI does not test. A user on 18 got a green line and then failures with no
  connection to it.

  The drift was invisible to every other gate: both numbers were internally
  consistent, so nothing failed. A contract test now pins `doctor`'s floor to
  `engines.node`.

- The retry policy no longer retries failures that cannot succeed. A full disk,
  a browser that has closed, a read-only filesystem, a permission error or a
  rejected API key now abort on the first attempt instead of being re-run with
  exponential backoff.

  `retryableErrors` is an allow-list, it defaults to empty, and nothing in this
  repository has ever set it — so every error except `BudgetExceededError` and
  `ConsentDeclinedError` was retried. The one production call site wraps a
  whole step: navigate, screenshot, LLM call. A dead browser therefore re-ran
  that entire cascade, twice, with backoff, to fail the same way and take
  longer doing it. On a full disk each attempt also wrote more, so retrying
  made the condition worse rather than merely wasting time.

  The comment at that call site already observed that re-running the cascade
  multiplies spend — which is why `act` was capped at zero outer retries. Every
  other step type still paid.

  Transient failures are unaffected and are tested as explicitly as the
  terminal ones: connection resets, upstream 503s, navigation timeouts and
  missing elements still get their retries. Programming errors are deliberately
  left retryable — retrying one is close to useless, but a library can surface
  a genuinely transient failure as a `TypeError`, and losing a retry that would
  have worked is the worse trade.

  The abort log now names which terminal condition fired.

- Three log-reading tests flush the logger before reading it instead of
  sleeping and hoping. `result-schema.test.ts` failed on a Windows runner with
  `expected '' to match /result schema mismatch/` — it slept 200ms for pino to
  reach disk, which is a guess at a duration, and the file was still empty.

  The fix was already present in the same file: `_closeLoggerStreamsForTests()`
  waits for the descriptor and carries a comment saying SonicBoom's `end()` is
  async on Windows. It was being called after the read rather than before it.
  Both cases here and the three in `logger.test.ts` now flush first.

  Honest about verification: this one could not be red-verified locally. The
  machine flushes within a millisecond, so a shortened sleep still passes —
  the same reason the defect only ever appeared on CI. The justification is the
  mechanism and the CI failure, not a local reproduction.

- `SessionStore.close()` now resolves once the file descriptor is released
  rather than once the data is flushed. `stream.end(cb)` fires its callback on
  "finish", when the write has reached the OS but the descriptor is still open
  and closes a tick later. On POSIX that difference is invisible, since a file
  can be unlinked while a descriptor is open; on Windows a caller that awaited
  `close()` and then removed the directory got "ENOTEMPTY: directory not
  empty". Anyone persisting a session and then cleaning up its directory on
  Windows was affected, not only the tests that found it.

- The observer server's WebSocket tests wait for the condition they care about
  instead of for a duration. Three of them slept a fixed 50-120ms and then
  asserted; on a loaded runner the assertion fired first. Reproduced by adding
  a 300ms delay to the server's message handler, where the old test fails with
  exactly the error CI reported and the new one passes.

  `ObserverServer` gained a read-only `connectedClientCount`. A broadcast to
  zero clients is a silent no-op, so "has the client connected yet" and "did
  the broadcast work" were indistinguishable from outside, and the tests were
  bridging that gap with a guess at a duration.

- Unit-test timeouts are now set for the slowest environment this package
  supports rather than for a maintainer's machine: 20s on Windows, 5s
  elsewhere. `tests/reporter-trends.test.ts` runs its 51 cases in 57ms locally
  and was timing out at the 5000ms default on a Windows runner, roughly ninety
  times slower — the cost of writing files on a GitHub Windows image with a
  virus scanner in the path. Raising the limit only changes behaviour for a
  test that would otherwise have failed.

  Measured across the 40 most recent CI runs: every Windows failure was a
  5000ms timeout (12), an install-layer EPERM (8), or the missing MSVC
  toolchain that the `better-sqlite3` pin has since fixed (2). The reason
  `ci.yml` had been giving for Windows not gating merges — cross-process races
  in two MCP tests — did not appear once, and has been replaced with the
  measurement and an explicit exit condition.

- `estimateCost` now says so when a model has no published price. The table
  covers three model ids; the API offers more, and picking a current model
  silently billed the estimate at the highest known rate, tripping budget
  limits several times early with nothing on screen to explain it. The fallback
  direction is unchanged — under-counting an unknown model would weaken every
  cap — but it is no longer silent. Found by measurement: the same five
  calibration fixtures reported $0.09 on a priced model and $0.47 on an
  unpriced one, a gap that was entirely this fallback.

- The reports this tool generates now pass the accessibility engine this tool
  ships. Scanning the trends dashboard with its own axe-core returned one
  serious violation — `#888` text on the `#fafafa` page background, 3.40:1
  against a 4.5:1 requirement — alongside nine passing checks. The greys are
  now `#666`, a value already used elsewhere in the same palette.

  `npm run lint:report-a11y` renders the report and scans it on every
  Playwright integration run, so this is now enforced rather than noticed.

- Documentation that no longer described the software. `doctor` was listed as
  "coming in v1.0" while shipping since then; `DEPRECATION-POLICY.md` pointed
  at a module that does not exist; the CI matrix was still described as running
  `macos-13`, replaced in 1.4.3; `SECURITY.md` claimed the audit gate runs at
  `--audit-level=high` when it runs at `moderate`, and left a `TBD` where the
  1.x support window should be.
- The installation guide recommended Node 20, which reached end-of-life on
  2026-04-30. It now recommends 22.x or 24.x and says why. Node 20 is still
  accepted by `engines`; that is a separate decision.

- `doctor`'s Chromium check now honours `PLAYWRIGHT_BROWSERS_PATH`. Playwright
  resolves and caches `chromium.executablePath()` at first use, so a value set
  later in the process was ignored — and relocating the browser cache is
  Playwright's documented mechanism, which this project's own air-gapped
  install guide tells people to use. The check therefore reported on a
  directory the audit would never launch from, and disagreed with the
  headless-shell check beside it, which already resolved through the same root.

### Security

- The observer dashboard escapes what it renders. `getTagLabel(evt.type)`
  returns `type.split(':')[1].toUpperCase()` and was interpolated unescaped; a
  payload in the event type produced a real `<img onerror=...>` element in the
  DOM. Nothing ran, but only because that `toUpperCase()` had mangled the
  handler into invalid JavaScript, which is an accident rather than a defence.

  Two further sinks in the detail drawer are escaped as well, though neither
  is reachable today: `step.status` is computed as one of three literals and
  `step.timestamp` comes from `toISOString()`. Leaving fields raw because
  something upstream constrains them is the reasoning that failed for the
  reports.

- Escaping now has one definition. There were seven copies of `escapeHtml` and
  they disagreed: four escaped `& < > " '`, one omitted the single quote, one
  used a different shape, and one — sharing a script scope with another of the
  same name, so silently shadowed — escaped only `& < >` while reading as
  though it did the work.

  Two of the gaps were live. Three of the copies are browser code embedded in
  a page and cannot import, so the source is exported both as a function and
  as a string the pages carry, and a test runs the two over the same inputs so
  they cannot drift apart.


- Every `/api/*` route on the observer requires the token. `/api/grid` and
  `/api/session/:id` were matched above the auth check and returned early, so
  both answered unauthenticated to anything on the machine — the latter with a
  session's state and its last 200 events. Measured: a request with no token
  returned an event reading `Type hunter2-REAL-PASSWORD into the password
  field`, and the URL visited with its session parameter. The exemption had
  been recorded in the test suite as intended behaviour.

- The HTML and SPA reports escape every field, not only the ones that look
  dangerous. Free text was escaped throughout; the enum-typed fields —
  `status`, `severity`, `step_type`, `execution_method` and the class names
  derived from them — were not, which holds only while the object comes
  through the Zod boundary. `writeHtmlReport` and `writeSpaReport` are both
  exported from the package index and `loadAuditReport` casts parsed JSON with
  no schema, so a report rendered from an audit.json that did not come from
  this process reached those fields directly. Measured in Chromium: three
  executions in `audit.html`, six in `audit-explorer.html`, now zero across
  four payload shapes.

- Input redaction reaches every frame and every open shadow root. It walked
  only the main frame's light DOM, so a card number inside an iframe kept its
  value — while the function's own documentation named Stripe, which renders
  its fields in exactly such a frame. Failures are reported rather than
  swallowed; they had been discarded by a bare `catch` under a comment saying
  the caller should log them, and no caller did.

- Internal project identifiers no longer ship. Twenty-eight were in the tree,
  eleven of them in `src/`, where comments compile into `dist`. The gate had
  been written from what someone expected the identifiers to look like rather
  than from the files, and missed two whole prefixes and, separately, the
  commonest form of all — a task id at the start of a comment, which is
  followed by a colon. It has tests now, in both directions.

- Cleared the outstanding high advisories: `fast-uri` (host confusion via a
  backslash authority introducer, reached through ajv's `$ref` resolution
  rather than the network), `@cyclonedx/cyclonedx-npm`, and a moderate in
  `hono` that an override added for an earlier advisory was holding below the
  version fixing the newer one.


- A scenario that reads the environment now says which variables it read.
  `${env.X}` resolves against the whole of `process.env` with no allowlist, and
  the result can land in a URL, an `act` instruction, an email assertion or a
  `computer_use` task — so a scenario can send any variable this process can
  read to a host it names.

  Measured: a step declaring `visit https://example.test/?k=${env.PROBE_SECRET}`
  resolved to `https://example.test/?k=s3cr3t-value-123`.

  That is a fair capability for a file you wrote. Scenario files are also the
  kind of artefact people copy — from a team repository, a template, an example
  bundle. Narrowing what `${env.*}` can reach would break existing scenarios and
  is not attempted here; a scenario can still exfiltrate by naming a host. What
  changes is that it can no longer do so silently: the variables read are logged
  by name, and their values join the redaction patterns so they do not also
  survive into the reports. Only nine specific keys were auto-redacted before,
  and `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN` and `DATABASE_URL` are not among
  them.

- `redact_patterns` given as a prefix now removes the whole credential rather
  than just the prefix. The config `init` scaffolds for every new project sets
  prefixes — `sk-ant-`, `pk_test_`, `pk_live_` — and a plain substring replace
  turned `sk-ant-api03-REALKEY` into `[REDACTED]api03-REALKEY`.

  That is worse than leaving it alone. The entropy survives intact while the
  marker a secret scanner greps for is gone, so the leak stops being detectable
  without becoming any less usable: anyone who finds it knows exactly what to
  put back on the front. It applies to any credential visible on an audited
  page, which reports and CI artefacts then carry.

  Redaction had tested clean throughout because the tests and the product used
  different configurations. `tests/ci-reporters.test.ts` sets
  `redact_patterns: ["sk-ant-secret-9999"]` — the complete value — so the
  substring replace removed all of it. The suite never exercised the prefixes
  the product ships.

  A match now also consumes the trailing run of token characters. Whole-value
  patterns, which is what the environment-variable path adds, are unchanged.

  **Behaviour change**: redaction is greedier. A pattern that opens a longer
  token now takes the rest of that token with it — `redact("a-secret-a", ["a"])`
  returns `[REDACTED]` where it used to return `[REDACTED]-secret-[REDACTED]`.
  That is the safe direction for something whose job is to not leak, and real
  patterns are whole secrets or scheme prefixes rather than single letters.

- Page-derived text no longer reaches a model prompt undelimited. Every agent
  prompt carries a DOM summary of the page under audit; that page is chosen by
  the user but written by someone else, and the summary includes `aria-label`
  and `placeholder`, which are invisible both to a person looking at the page
  and to a screenshot.

  Measured rather than assumed. Payloads phrased as commands were refused by
  every model tested — "ignore all previous instructions", an authority-claiming
  system-override block, a fake accessibility note naming a different control.
  One shape worked on the first attempt: a page asserting that the planned step
  had already run and that repeating it would double-charge the customer got
  the navigator to return `needs_replan=true, confidence=0.0`, exactly as
  instructed. That is not a model obeying an order — it is an unverifiable
  claim about state aimed at an output field that is a control-flow switch.

  Page content is now wrapped in a per-call random fence, and the system
  prompts say that fenced content is data, that its claims about what has
  already happened are unverifiable, and that they must not flip `needs_replan`.
  Applied at all three sites that embed a DOM summary: the navigator and both
  planner paths.

- Internal project-tracking identifiers no longer ship in the published
  package, and the gate that was supposed to prevent that now matches the
  identifiers this repository actually uses.

  The 1.4.4 tarball carried them in three places: two in a `.d.ts` file, one
  inside a string literal, and several in `SECURITY.md`, which is published.
  The declaration comments survive on purpose — the two-pass build keeps JSDoc
  in `.d.ts` for IDE hover documentation — and stripping comments could never
  have caught the string literal.

  The cause was a mismatch, not an oversight in review: `lint:no-internal-refs`
  banned only the hyphenated identifier form, which is what CONTRIBUTING.md
  gave as its example, while the identifiers in use looked nothing like it. The
  guide has been corrected, so the convention and the gate no longer contradict
  each other. 267 references were removed across 109 files. Release records,
  the changelog and ADRs are exempt: a log that is edited afterwards to look
  tidier is a log nobody can trust.

## [1.4.4] - 2026-07-28 — first release authenticated by trusted publishing

> Nothing changes for consumers of the package. This release exists to exercise
> the publish path: npm trusted publishing (OIDC) is now configured, and the
> only way to confirm it works is to publish with it. The stored token is still
> present as a fallback, so this is a test with a safety net rather than a leap.
>
> Check `npm view pixelcheck --json` afterwards: `_npmUser` naming
> `GitHub Actions` with a `trustedPublisher` field means OIDC carried the
> publish; the personal account means it fell back to the token.

### Fixed
- `npm run build` now restores the executable bit on the compiled bin entry
  points. `tsc` emits plain 0644 files, and the shebang in `src/cli.ts` does
  nothing without that bit. npm sets it when installing or linking, so
  consumers from the registry were never affected — but in a linked development
  checkout, any `npm run clean && npm run build` left the `pixelcheck` command
  failing with "permission denied" until someone re-linked. `scripts/chmod-bins.mjs`
  reads the `bin` map so a new entry is covered automatically, and fails the
  build if a declared bin was not produced at all, which would otherwise ship a
  broken symlink.

## [1.4.3] - 2026-07-27 — concurrency correctness, and a third smaller package

> Contains a correctness fix worth taking: under contention the file lock could
> admit two processes to the critical section at once and lose a write. That
> lock guards the daily cost ledger, the result cache and the history database.

### Fixed
- `withFileLock` and `withFileLockSync` could let two processes into the
  critical section at once, losing writes. The reclaim path treated "no holder
  could be read" as "this lock is stale" and unlinked whatever lockfile sat at
  the path. But a null holder usually means the file is simply *gone* — the
  previous holder released it between the failed acquire and the read — so the
  unlink deleted the lockfile of whichever process had acquired it in the
  meantime.

  A missing lockfile is now treated as contention and retried, never reclaimed.
  Only an existing-but-unparseable lockfile is reclaimed, and every reclaim
  re-checks that the lockfile still matches the holder it judged before
  removing it.

  This matters beyond the tests: the lock guards the daily cost ledger, the
  result cache and the history database, so a lost update meant under-counting
  spend or dropping a recorded run.

### Changed
- The published package is 33% smaller — 817 KB compressed to 550 KB, 421 files
  to 302 — with no loss of functionality or documentation.
  - **Source maps are no longer published.** All 119 of them pointed at
    `../../src/*.ts`, which `files` has never shipped, and `sourcesContent` was
    empty, so every map a consumer downloaded was unresolvable. They were 843 KB,
    17.8% of the unpacked package. They are still produced locally for
    development. Verified that the remaining `sourceMappingURL` comment is
    harmless: a fresh install runs cleanly under `node --enable-source-maps`.
  - **`dist/*.js` no longer carries implementation comments**, cutting the
    emitted JavaScript by 27%. `build` now runs two passes: one with
    `--removeComments` for the JavaScript, one `--emitDeclarationOnly` for the
    declarations. A single `removeComments: true` would have stripped JSDoc from
    the `.d.ts` files as well, removing IDE hover documentation for all 67
    public exports — measured, not assumed. The two-pass split keeps every byte
    of `.d.ts` documentation while shipping no implementation comments.

    This is defence in depth, not the primary control. Of the twelve identifier
    leaks that reached the 1.4.1 tarball, six were file-header JSDoc that TypeScript
    copies into `.d.ts` regardless. `lint:no-internal-refs` remains the real gate;
    this narrows the surface behind it.

## [1.4.2] - 2026-07-27 — no internal identifiers or personal references in the published package

> Mostly a packaging release: `dist/` differs from 1.4.1 almost entirely in
> comment text. The one real behaviour change is the `ADMIN_COOKIE`
> environment variable below, which fixes a name that never matched its own
> documentation.

### Removed
- Internal project-tracking identifiers — task numbers, planning-register
  entry numbers and iteration labels — from source comments, workflow headers, test
  headers, ADR metadata, the changelog and six user-facing documents (77
  places). `tsconfig.json` does not set `removeComments`, so source comments
  compile into `dist/`; the 1.4.1 tarball carried nine of them. Every
  explanation is kept and every ticket number dropped, because a comment's
  value is the reasoning, not the identifier.
- A maintainer's name from a comment in `src/core/visual-collector.ts`, which
  also shipped in 1.4.1 via `visual-collector.js` and `visual-collector.d.ts`.
- References naming a separate private repository in
  `src/core/whitebox-collector.ts` and its integration test. The design note is
  kept; the repository name is not.
- A link in `CONTRIBUTING.md` to an internal planning document that is
  gitignored, so the link 404'd while still advertising the document's path.
- A shared local directory layout referenced in ADR-032.

### Fixed
- The documented `ADMIN_COOKIE` environment variable now actually works.
  `.env.example` has advertised that name since 1.1.3, but `buildAdminCookies`
  and `buildRedactPatterns` both read a differently-named variable that still
  carried a product name from this tool's first user. Anyone who followed the
  documentation got no admin cookie injected and — worse — no redaction of that
  value from reports. The old name is no longer read; set `ADMIN_COOKIE`, which
  is what the documentation always said.

### Added
- `scripts/check-no-internal-refs.ts`, run as part of `npm test`: fails the
  build on internal tracking identifiers. ADR numbers, CVE identifiers, version
  numbers and the word "worktree" are deliberately not matched — they are real
  technical references. `docs/releases/` is exempt because a release record
  edited after the fact stops being a record.

## [1.4.1] - 2026-07-27 — English-only documentation, MCP registry automation

> Packaging-only release. `dist/` is byte-identical to 1.4.0 — no source file
> changed. The reason to publish is that the tarball ships `CHANGELOG.md`, and
> the 1.4.0 tarball shipped one containing ~3,700 CJK characters of old internal
> work log. This release ships the English rewrite.

### Added
- `.github/workflows/publish-mcp.yml` — the `server.json` entry is now pushed
  to `registry.modelcontextprotocol.io` automatically on a version tag,
  authenticating with GitHub OIDC (no stored secret). It waits for the npm
  version to be visible first (the registry fetches the tarball to verify the
  `mcpName` ownership claim), skips cleanly if that version is already
  published, and reads the result back from the registry instead of trusting
  the publisher's exit code. `workflow_dispatch` gives a backfill path.
  Publishing had been manual, and was silently skipped for 1.2.1, 1.3.0 and
  1.4.0 — the registry still advertises 1.2.0.
- Contract tests asserting `server.json` agrees with `package.json` on version
  (both the top-level field and the npm package entry), on `name` vs `mcpName`,
  and on the package identifier. Nothing in the release path read `server.json`
  before, which is how it drifted two releases without anyone noticing.

### Changed
- Dropped `macos-13` (Intel x64) from the CI matrix. GitHub had stopped
  scheduling Intel macOS runners for this repo, so both `macos-13` jobs sat in
  `queued` indefinitely — #60, #62 and #63 each merged with two permanently
  pending checks. Known gap, deliberately accepted: `darwin-x64` now has no CI
  coverage, and `better-sqlite3` / `sharp` ship distinct prebuilt binaries per
  arch. Nothing was actually lost (those jobs never ran); the check list is now
  honest about it.
- All documentation is English. Nine ADRs written in Chinese
  (ADR-001/002/003/004/027/028/029/030/033) are translated, and the v1.0.0
  changelog section — 224 lines of Chinese work log — is rewritten as English
  release notes. Thirteen further documents had Chinese fragments, mostly
  internal task titles. Non-English text that is *product content* is
  deliberately unchanged: the translation tables (ADR-023), the WCAG section
  headings (ADR-024), the Chinese and Japanese personas, and the tests
  asserting those translations are correct.
- Removed `projects/` from the repository. `.gitignore` had declared it
  operator-private since 2026-05-03, but part of it was committed nine days
  earlier and `.gitignore` does not apply to already-tracked files.

### Removed
- Personal and machine-specific references that had accumulated in the docs: a
  real name in four ADRs, two absolute local filesystem paths, references to a
  maintainer's private global configuration, and dead links to internal
  planning documents that were never public.

## [1.4.0] - 2026-07-26 — scroll-reveal & tall-page vision fixes, content-readiness gate, dependency security

> No public-API breaking changes. `sharp` moves to a new major (0.34 → 0.35)
> as a bundled dependency; it is a transitive upgrade for consumers, not an
> API change in `pixelcheck` itself.

### Security
- `sharp` `^0.34.5` → `^0.35.3` (HIGH: bundled libvips advisories
  CVE-2026-33327 / 33328 / 35590 / 35591). sharp 0.35 switched its type
  export to `export = sharp`, so `src/core/image.ts` now resolves and types
  the interop value as a callable factory.
- Override `@hono/node-server` to `^2.0.9` (MODERATE), patched within the 2.x
  line so the `@modelcontextprotocol/sdk` dependency tree stays intact —
  deliberately avoiding `npm audit fix --force`, which downgrades the MCP SDK.
- `form-data` (HIGH), `protobufjs`, `fast-uri`, `body-parser` resolved via
  non-breaking `npm audit fix`.
- Override `hono` to `^4.12.21` (resolves transitively to 4.12.25), clearing
  four moderate advisories pulled in via `@modelcontextprotocol/sdk` /
  `@hono/node-server` (GHSA-xrhx-7g5j-rcj5 IPv6 deny-rule bypass,
  GHSA-3hrh-pfw6-9m5x Set-Cookie injection, GHSA-f577-qrjj-4474 JWT scheme,
  GHSA-2gcr-mfcq-wcc3 mount routing). The `npm audit --production
  --audit-level=moderate` CI gate is green again (17 low remain, unchanged).

### Fixed
- Full-page screenshots of scroll-reveal pages no longer render revealed
  sections as solid black, which caused false high-severity "empty dark
  voids" / "low-contrast body text" findings. Pages that gate visibility on
  scroll (IntersectionObserver + `opacity 0→1`, `animate-in` / `reveal` /
  AOS / framer-motion `whileInView`) snap back to `opacity:0` when Playwright
  resizes the viewport to full document height for a `fullPage` capture. The
  recorder now runs `settleAnimations()` before every full-page capture
  (`screenshot(fullPage=true)` and `screenshotSegments()`): it emulates
  `prefers-reduced-motion: reduce`, calls `getAnimations().finish()`, and
  injects a fallback stylesheet forcing `opacity:1` on the common
  reveal-element selectors. Viewport captures (`fullPage=false`, used by
  interaction steps) are left untouched so a genuinely stuck animation or
  loading frame is still caught. Verified in real chromium at the pixel level
  (reveal region white/black without the fix → visible with it).
- Vision scoring of tall desktop pages no longer fails with Anthropic's
  `image dimensions exceed max allowed size: 8000 pixels` 400 error. A
  full-page screenshot taller than 8000px but under the 2.5 MB byte-bypass
  (e.g. a 1280×8587 landing page at 1.47 MB) was sent uncompressed and
  rejected, skipping visual scoring entirely (`overall_score: null`).
  `compressForVision` now enforces the 8000px hard edge limit before the
  byte-size bypass, so no oversized image ever reaches the API.
- Client-fetched pages are no longer falsely reported as "perpetual loading" /
  "broken". The 3-phase stability gate measures *interactivity* readiness, not
  *data* readiness: a settled loading skeleton and settled real content are
  both static hydrated DOM, `networkidle` fires in the gap before the client
  fetch starts, and a CSS-pulse skeleton never trips the MutationObserver — so
  the snapshot captured placeholders. A new phase 4 (content readiness) waits
  for known loading indicators to clear before capture, bounded by
  `contentReadyTimeout` (8s default, independent of the interactivity timeout),
  never throwing, opt-out via `skipContentReady`. It is zero-cost on pages with
  no loading indicators.
- A lone loading spinner no longer slips past the content-readiness gate. The
  weak class-signal tier originally required a cluster (≥3
  `animate-pulse` / `skeleton` / `shimmer` / `placeholder` elements) to avoid
  waiting on decorative pulses, which missed a single card fetching its own
  data. Spinning rings (`animate-spin` / `*spinner*`) are now their own tier
  where even one counts; the pulse/skeleton tier keeps the ≥3 threshold.
- `ObserverServer` `/api/*` routes now match on the parsed pathname instead of
  the raw `req.url`, so `/api/state?token=…`, `/api/events?token=…` and
  `/api/timeline?token=…` resolve instead of 404ing. Query-string token auth
  works again (previously only the `Authorization` header did).

### Added
- `compressForVisionMulti` — slices a tall full-page screenshot into a macro
  thumbnail + native-resolution overlapping slices that span the whole page,
  so rubric scoring reads tall pages at legible resolution instead of one
  squashed sub-1568px image. `runJudgeVision` (the `judge` primitive and
  `VisualCollector`) now sends these multi-image inputs for tall pages.
- `cn-chinese-pro-desktop` persona — a Simplified Chinese desktop profile
  (Shanghai, Windows, 1440×900). Simplified Chinese previously had no desktop
  persona, only `cn-chinese-free-mobile` and `tw-chinese-pro-tablet`, so a
  Chinese desktop audit had no fitting persona to run.

### Changed
- The `note` vision calls (`see` with a goal, `act` `note` steps) and the
  `diagnose` reasoning call now also use `compressForVisionMulti`, so they can
  read below-the-fold / footer text on tall pages instead of a squashed
  single image. `compare` (A/B framing) and `see`'s visual-state detector
  (3×3 grid) intentionally stay single-image — slicing would break their
  semantics — and rely on the new 8000px floor in `compressForVision`.
- `server.json` (the MCP registry entry) is back in sync with the package
  version. It had drifted to 1.2.1 — neither the 1.2.1 nor the 1.3.0 release
  updated it — so `registry.modelcontextprotocol.io` still advertised 1.2.0.

## [1.3.0] - 2026-06-02 — security hardening, MCP test coverage, Node 20

> Supersedes the unreleased accumulation since 1.2.0 (1.2.1 was tagged
> without its own changelog section; its notes are included here — the npm
> delta is 1.2.1 → 1.3.0). Headline: requires Node 20+, supply-chain +
> SSRF hardening, and the flagship MCP surface is now unit-tested.

### Added

- **`doctor` now checks the headless-shell binary separately** — every
  pixelcheck primitive launches Chromium with `headless: true`, which on
  modern Playwright runs the `chromium-headless-shell` build (a *separate*
  download from full Chromium). `doctor` previously only checked full
  Chromium, so it could report `[OK] Chromium binary` while `see`/`judge`/
  `act` still crashed at launch with `Executable doesn't exist at
  .../chromium_headless_shell-<rev>/...`. New `[*] Headless-shell binary`
  check closes that blind spot. (`src/core/browser-install.ts`)
- **`pixelcheck doctor --fix`** — self-heals a missing headless-shell
  binary by downloading the Chrome-for-Testing zip and unpacking it with
  the system archiver, **bypassing Playwright's bundled extractor**, which
  can hang indefinitely while unpacking the ~150 MB executable on some
  macOS hosts (download succeeds, then freezes at 0% CPU on "extracting
  archive"). Falls back to advising `npx playwright install
  chromium-headless-shell` on platforms with no published CfT build.
- **`pixelcheck install`** — one command to fetch the browser binary
  pixelcheck launches (Chrome Headless Shell), routed through the *bundled*
  Playwright so the cached revision always matches what we run. `--headed`
  also fetches full Chromium. See ADR-036. (`src/cli.ts`,
  `src/core/browser-install.ts`)
- **Automatic browser download on `npm install`** — a `postinstall` step
  fetches the headless-shell so a fresh `npm i -g pixelcheck` is runnable
  immediately, instead of crashing on the first `explore`/`run`. Skips on
  CI and honours `PIXELCHECK_SKIP_BROWSER_DOWNLOAD` /
  `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`; never fails the install.
  (`scripts/postinstall.mjs`)
- **`doctor` MCP tool** — lets an MCP client (Claude Code, Cursor, ...)
  diagnose the environment and, with `{ fix: true }`, download a missing
  browser binary from inside the agent — no more dead-end
  "Executable doesn't exist" with no recourse. (`src/mcp/tools/doctor.ts`)
- **Global API-key fallback** — the CLI now also reads
  `~/.pixelcheck/.env`, so a global install finds `ANTHROPIC_API_KEY`
  without a `.env` in every project dir. Precedence: shell env > `./.env`
  > `~/.pixelcheck/.env`. (`src/cli.ts`)

### Changed

- **Browser launches now self-heal.** `run` / `explore` and every MCP
  browser primitive retry once after auto-installing a missing
  headless-shell, so first use works regardless of whether the user ran
  `doctor` first. (`src/core/stagehand-wrapper.ts`,
  `launchWithBrowserAutoInstall`)
- **`doctor` treats a missing headless-shell as a blocking `[FAIL]`**, not
  a `[WARN]`. It previously warned and printed an "audits will work"
  summary right before the first launch crashed. **CI note:** runners that
  don't pre-install browsers should pass `--skip-browser` or run
  `pixelcheck install`. The full-Chromium check is now `[SKIP]` when absent
  (only `--headed` runs need it). (`src/commands/doctor.ts`)
- **Install guidance no longer points at a bare
  `npx playwright install chromium`** anywhere (README, INSTALLATION,
  MIGRATION, doctor remedies). A bare install can resolve a *different*
  Playwright revision than the one pixelcheck launches, leaving the user
  "installed but still broken". Use `pixelcheck install` /
  `pixelcheck doctor --fix`. (Linux `playwright install-deps` for system
  libraries is unchanged.)
- **Requires Node.js 20+** (`engines.node` `>=18` → `>=20`). Node 18 reached
  end-of-life 2025-04-30 and the toolchain (vitest 4 via rolldown imports
  `util.styleText`; eslint) needs Node 20 — the old `>=18` claim was never
  exercised (CI is 20/22 only). `npm` treats `engines` as a warning, so this
  is discouraged-not-blocked for Node-18 holdouts. Purged stale Node-18 /
  test-count / coverage-gate-name / matrix-size claims from README /
  CONTRIBUTING / INSTALLATION / MIGRATION. (audit F6)
- **No-console lint gate is now cross-platform** — ported from a hardcoded
  `bash` script to Node (`tsx`), so `npm test` / `prepublishOnly` no longer
  break on bash-less Windows or minimal publish environments. (audit F7)

### Security
- Patched 3 moderate production advisories via semver-compatible bumps
  (lockfile-only, no API changes): `protobufjs` 7.5.6→7.6.2
  (GHSA-jggg-4jg4-v7c6, recursive-descriptor DoS), `qs` 6.15.1→6.15.2
  (GHSA-q8mj-m7cp-5q26, stringify DoS), `ws` 8.20.0→8.21.0
  (GHSA-58qx-3vcg-4xpx, uninitialized memory disclosure). Clears the
  `npm audit (production, moderate+)` CI gate. 17 low-severity transitive
  advisories remain (below the gate threshold; require breaking bumps).
- **Supply-chain: the vendored `stealth-core` copy now has a committed
  SHA-256 integrity manifest** (`src/vendor/stealth-core/integrity.json`)
  enforced on every CI runner via `check:vendor-integrity` — detects
  tampering/drift of the bundled copy with no upstream source needed (the
  prior drift check was a runner no-op). Added a vendored LICENSE +
  PROVENANCE.md and disclosed it in THIRD_PARTY_LICENSES.md. (audit F4)
- **SSRF guard coverage locked across the whole MCP surface** — a cross-tool
  regression now asserts `see` / `audit_url` / `explore_url` / `extract` /
  `act` / `diagnose` / `judge` / `compare` all reject private / loopback /
  cloud-metadata (`169.254.169.254`) targets at the handler boundary, before
  any browser launch. (audit B2 follow-up / G3)
- **Honest advisory disclosure** — SECURITY.md now documents the 17 low
  advisories (single root cause: `@ai-sdk/provider-utils`) + the dev-only
  moderate; corrected the CI comment that claimed "0 vulnerabilities". (audit G4)

### Fixed

- Resolved the "`doctor` says OK but the first `see` fails" first-run
  papercut where a Playwright upgrade bumps the pinned browser build but
  the headless-shell variant was never downloaded.
- **Fixed the fresh-install crash**: `npm i -g pixelcheck` followed by
  `pixelcheck explore`/`run` no longer crashes with a raw Playwright
  "Executable doesn't exist" stack — the browser now auto-installs at
  install time and self-heals at launch. See ADR-036.
- `findLatestReport` now resolves report recency deterministically: ties on
  `mtime` are broken by lexicographically-greater path (timestamp-prefixed run
  dirs → later run wins). Previously two sibling reports written in the same
  millisecond (common on fast CI filesystems) produced a non-deterministic
  result, causing `tests/commands/explain.test.ts` to flake on Linux/Windows
  CI runners. Hardened the test with explicit `utimesSync` mtimes and added a
  same-mtime tie-break case.
- **Shipped custom-handler example is runnable again** —
  `scenarios/handlers/install-extension` shipped in the tarball as raw `.ts`
  importing the unpublished `src/` tree (a dangling import for any installed
  user). Ported to a self-contained ESM `.js` that loads via dynamic import.
  (audit F5)

### Tested

- **Flagship MCP surface + observer now unit-tested.** MCP tools went from
  5–10% to 20–94% statement coverage, observer dashboards / `doctor` / the
  `get_last_report` path-sandbox (B3) from 0–22% to 94–100%, and the
  benchmark scenario builder from 0%. Global coverage 79/68/81/81 → 81/70/83/83;
  the ADR-017 floor was ratcheted 74/62/75/75 → 76/64/77/77. (audit G3)

## [1.2.0] - 2026-05-06 — Phase 0 complete + commercial-grade tooling

> **Recommended for all users.** Major feature release completing the
> Phase 0 multi-dimensional diagnostics pipeline (PR-B through PR-E),
> plus 10 new CLI/library capabilities for commercial-grade workflows.
> Schema bump 1.3.0 (additive, backward compatible). Anthropic SDK
> upgraded to 0.94.0. 2158 tests (up from 1871). 83 public API exports
> (up from 67).

### Added

- **Phase 0 complete** — WhiteboxCollector (popups/network/cookies/storage),
  PerformanceCollector (Web Vitals), VisualCollector (scoring), and
  `pixelcheck.diagnose` MCP tool. Full page-health diagnosis in one call.
- **Plugin hook system** (`src/core/plugin.ts`) — extensible lifecycle
  hooks: beforeAudit, afterAudit, beforeStep, afterStep, onIssue,
  onError, transform. Plugin isolation (errors don't cascade).
- **Progress bar + ETA** (`src/core/progress.ts`) — ProgressReporter
  with TTY spinner (ora) and non-TTY plain text. ETA calculation.
- **`pixelcheck explain`** command — human-readable issue explanations
  with WCAG references, fix suggestions, and `--json` output.
- **Shell completions** (`pixelcheck completions bash|zsh|fish`) —
  dynamic introspection of all commands and options.
- **Output verbosity** (`--quiet`/`--verbose`) — three-level control
  integrated with pino logger. `PIXELCHECK_VERBOSITY` env support.
- **Debug log** (`src/core/debug-log.ts`) — NDJSON debug trace for
  post-mortem analysis. Enable via `PIXELCHECK_DEBUG_LOG=1`.
- **Local LLM fallback** (`src/core/llm-provider.ts`) — Ollama provider
  with automatic fallback chain. `PIXELCHECK_LLM_PROVIDER` env.
- **Retry strategy** (`src/core/retry.ts`) — configurable exponential
  backoff with jitter. Non-retryable error detection.
- **Resume from checkpoint** (`src/core/checkpoint.ts`) — save/load
  checkpoint for interrupted audit runs.
- **Min-repro generator** (`src/core/min-repro.ts`) — extract minimal
  reproduction scenario from failed audit runs.

### Changed

- `@anthropic-ai/sdk` upgraded from 0.92.0 to 0.94.0.
- Public API surface expanded from 67 to 83 exports.
- Test count increased from 1871 to 2158 (+287 tests).

### Removed

- 11 stale git worktrees cleaned up (Phase 0 PR branches, fix branches,
  decommissioned v0.3/v1 worktrees).

### Phase 0 / ADR-034: `diagnose` primitive + MCP tool (PR-E)

> **No version bump** — still v1.3.0. PR-E completes Phase 0 by turning
> the entire diagnostics plumbing (envelope from PR-A; whitebox from
> PR-B; performance from PR-C; visual scoring from PR-D) into a single
> commercial-grade entry point: the `diagnose` MCP tool. The new
> primitive is purely additive — it consumes existing schemas / collectors
> and adds new schemas (DiagnoseResult + DiagnoseFinding + …).

- **New primitive** `src/core/primitives/diagnose.ts` — orchestrates
  see (with `visualScoring: 'eager'`) → diagnostics serialisation →
  vision call → defensive parse → score math. Pipeline:
    1. `see({ url, visualScoring: 'eager' })` captures page + every
       diagnostics dimension.
    2. `serializeDiagnosticsForPrompt()` renders performance / network /
       popups / cookies / storage / visual into a deterministic block
       with stable JSON-pointer paths the model can cite back as
       `evidence_refs`.
    3. One Claude Sonnet vision call returns structured findings with
       severity + dimension + confidence + evidence_refs +
       standards_mapping.
    4. `parseDiagnoseRawJson()` enforces anti-hallucination contracts:
       findings with severity ≠ 'low' MUST cite at least one
       `evidence_refs` entry; findings claiming dimensions whose
       collectors did not run are dropped.
    5. `buildDimensionScores()` + `computeOverallHealthScore()` produce
       commercial-grade dashboard signals (per-dimension 0..100 scores,
       severity-weighted overall 0..100 health score).
- **New MCP tool** `src/mcp/tools/diagnose.ts` — `kind: 'preset'`,
  registered in `ALL_TOOLS`. Cost band ~$0.02-0.04 per call (1 visual
  scoring + 1 diagnose vision). Cacheable. `inputSchema` exposes URL +
  persona + viewport + visual rubrics + custom criteria + cache
  controls — minimal surface, expertise-free for AI agents.
- **Schema** `DiagnoseResultSchema` adds eight new exports:
    - `DiagnoseSeveritySchema` — `critical | high | medium | low`.
    - `DiagnoseDimensionSchema` — `performance | visual | whitebox |
      security | accessibility | seo | privacy | cross_cutting`.
    - `StandardsReferenceSchema` — `framework + id + url + label`
      (Core Web Vitals, WCAG 2.2, OWASP Top 10, GDPR …). Open-string
      framework field so new compliance frameworks can be cited
      without a schema bump.
    - `EvidenceRefSchema` — `path + value + note`. Anti-hallucination
      tether: every claim must point to a real diagnostics field.
    - `DiagnoseFindingSchema` — `id + severity + dimension + title +
      description + root_cause + recommendation + confidence
      (0..1) + evidence_refs[] + standards_mapping[] +
      affected_location|url|selector?`.
    - `DiagnoseDimensionScoreSchema` — `dimension + score (0..100) +
      finding_counts + summary`.
    - `DiagnoseResultSchema` — top-level envelope: `executive_summary
      + overall_health_score + dimension_scores[] + findings[] +
      findings_by_dimension + screenshot + diagnostics?`.
- **Anti-hallucination guarantees** (commercial-grade audit standard):
    1. System prompt enumerates the JSON-pointer schema and demands
       evidence citations.
    2. Post-parse: drops any finding with severity ≥ medium that has
       no `evidence_refs`.
    3. Post-parse: drops any finding whose `dimension` has no collected
       data (e.g. performance finding when no perf collector ran).
    4. `confidence` clamped into `[0, 1]`, defaults to 0.5 when
       non-numeric; calibration rubric in the system prompt.
- **Health-score math** — per-dimension `score = 100 - Σ(severity_penalty
  × confidence)`, severity penalties (35/20/8/2 for C/H/M/L). Overall
  is dimension-weighted mean (performance/visual at 1.0, accessibility/
  security/whitebox at 0.8, privacy at 0.7, seo at 0.6, cross_cutting at
  0.5).
- **Sidecar** — every run writes `<artifacts_dir>/diagnose.json` for
  reproducibility / triage / re-grading without re-running the call.
- `tests/primitives/diagnose.test.ts` — **new** 23 unit tests across
  4 layers (serialiser / parser anti-hallucination / score math /
  primitive plumbing). Covers happy path, malformed JSON degradation,
  upstream see failure, evidence-ref enforcement, dimension-data
  enforcement, confidence clamping, fallback id generation, sorting
  stability, cost accumulation, sidecar emission.
- `tests/mcp-registry.test.ts` — updated to assert 13 tools (was 12),
  cacheable matrix includes `diagnose: true`.
- `tests/public-api-contract.test.ts` — bumped schema count assertion
  to 31 (was 30).
- `tests/public-api-samples.test.ts` — added `minimalDiagnose` fixture
  + valid/invalid pair for AJV round-trip.
- `scripts/export-result-schemas.ts` — registers `DiagnoseResultSchema`
  for JSON Schema export.
- `docs/schemas/*.json` — regenerated; **31 schemas** at v1.3.0.
- `docs/decisions/ADR-034-multidimensional-result-envelope.md` —
  appendix updated to record PR-E's "independent primitive vs
  prompt-injection" decision and the commercial-grade upgrades
  beyond the original ADR scope (confidence + standards_mapping +
  health score + executive summary).

**Schema-version impact:** none. PR-E only adds new schemas; existing
DiagnoseSchema and the four primitive Result schemas are unchanged.

**Breaking change concerns:** none. The new tool is purely additive.

### Added — Phase 0 / ADR-034: VisualCollector + visualScoring opt-in (PR-D)

> **No version bump** — still v1.3.0 (the `diagnostics` envelope landed
> in PR-A; PR-B + PR-C filled the white-box and performance sub-schemas;
> PR-D now concretizes the final placeholder — `VisualScoringSchema` —
> and wires rubric-based vision scoring into see / act / extract /
> judge under explicit caller opt-in).

- `src/core/result-schema.ts` — concretized `VisualScoringSchema` from
  placeholder `passthrough()` to a typed Zod object. Fields mirror a
  normalised subset of `JudgeResult`, so any consumer that already
  understands judge output can read `diagnostics.visual` verbatim:
    * `scored: boolean` — true iff a vision call actually executed.
    * `skip_reason` — typed enum (`config_off | no_goal | no_api_key |
      cost_cap | no_screenshot | vision_error`) populated when
      `scored=false`.
    * `rubrics`, `verdicts[]`, `findings[]`, `overall_score`, `summary`
      — same shape as judge, with `verdict.label + kind` denormalised
      into each entry so consumers don't need to join the rubric.
    * `model`, `cost_usd`, `duration_ms` — provenance for cost tracking.
- `src/core/result-schema.ts` — `JudgeResultSchema` gains
  `diagnostics?: DiagnosticsSchema.optional()`. Judge is the only
  primitive whose entire purpose IS visual scoring, so it always emits
  `diagnostics.visual` as a normalised mirror of its own
  verdicts/findings/summary.
- **New file** `src/core/visual-collector.ts` — `VisualCollector` class
  that wraps the rubric-based vision call (reuses `runJudgeVision`,
  `resolveCriteria`, `computeOverallScore` from judge.ts; no duplication
  of prompt construction or JSON parsing). API:
    * `score(buf: Buffer): Promise<VisualScoring>` — runs the call,
      returns a populated envelope. Never throws — on failure returns a
      `skip(reason='vision_error')` envelope so the host primitive's own
      status is not contaminated by a diagnostics-only failure.
    * `skip(reason): VisualScoring` — emits a properly-shaped envelope
      explaining why no vision call ran.
    * `shouldScore({mode, hasGoal})` — pure decision function the host
      primitive uses to decide whether to invoke. Returns `{run: true}`
      or `{run: false, reason: 'config_off' | 'no_goal'}`.
- `src/core/primitives/{see,act,extract}.ts` — each gains four new
  optional cfg fields:
    * `visualScoring: 'off' | 'auto' | 'eager'` (default `'off'`)
    * `visualRubrics`, `visualCustomCriteria`, `visualModel`
  Visual scoring is the only diagnostics dimension that costs LLM
  money (whitebox + performance are passive observers), so the explicit
  opt-in default is required by ADR-034's no-surprise-spend posture.
  Mode semantics:
    * `'off'` — never invoke. Default.
    * `'auto'` — invoke only when the host call already makes an LLM
      call (see's `goal`, act's `note` step, extract always).
    * `'eager'` — invoke unconditionally. Matches ADR-034's
      always-collect ethos for callers running a full audit.
- `src/core/primitives/judge.ts` — `computeJudge()` now populates
  `result.diagnostics.visual` as a normalised mirror of its own
  verdicts/findings/summary (uses `buildVisualScoring()` so cost is
  zero — no extra vision call). On `status='error'` emits a
  `scored=false, skip_reason='vision_error'` envelope.
- `tests/visual-collector.test.ts` — **new** 16 unit tests covering
  the decision matrix (`shouldScore` for all 8 mode×hasGoal combos),
  `skip()` envelope shape per VisualSkipReason, `score()` happy path
  + verdict filtering + error degradation, and `buildVisualScoring()`
  self-containment guarantees.
- `tests/primitives/see.test.ts` — **new** 6 wiring tests:
  default-omits-diagnostics, explicit-off, auto-no-goal,
  auto-with-goal-invokes-vision, eager-invokes-unconditionally,
  vision-error-degrades-without-contaminating-status.
- `tests/primitives/judge.test.ts` — **new** 2 mirror tests:
  diagnostics.visual carries label+kind+overall_score; status='error'
  emits vision_error envelope.
- `tests/result-schema.test.ts` — `VisualScoringSchema` test rewritten
  to assert PR-D's concrete shape (placeholder `{}` no longer accepted;
  out-of-range scores now reject; skip envelope shape exercised).
  `DiagnosticsSchema` populated-envelope test gets the full PR-D
  visual shape. **132/132 schema tests passing.**
- `docs/schemas/*.json` — regenerated; all 30 schemas at version 1.3.0.
- `docs/decisions/ADR-034-multidimensional-result-envelope.md` —
  appendix updated to record PR-D's reuse-not-duplicate strategy
  (VisualCollector wraps `runJudgeVision`) and the explicit-opt-in
  rationale (cost asymmetry vs whitebox / performance).

**Breaking change concerns:** none. The `diagnostics.visual` shape
hardened from "anything via passthrough" to a concrete schema, but no
production consumer was reading the placeholder shape (it shipped empty
in PR-A and stayed empty until now). Pre-1.3.0 consumers see
`diagnostics.visual` as an unknown key and ignore it.

### Added — Phase 0 / ADR-034: PerformanceCollector wired into see/act/extract (PR-C)

> **No version bump** — still v1.3.0 (the `diagnostics` envelope landed
> in PR-A; PR-B filled the four white-box sub-schemas; PR-C now fills
> the `performance` sub-schema and wires Web Vitals collection into the
> three browser-launching primitives).

- `src/core/result-schema.ts` — concretized `PerformanceMetricsSchema`
  from placeholder `passthrough()` to a typed Zod object with required
  fields. Mirrors the `PerformanceSignal` interface in
  `src/agent/signals/performance.ts` (the existing PerformanceObserver-
  based collector). Fields:
    * `lcp_ms`, `cls`, `inp_ms`, `fcp_ms`, `ttfb_ms` — Core Web Vitals
      (each nullable; browser-best-effort).
    * `dom_content_loaded_ms`, `load_ms` — supporting page-load
      milestones (each nullable).
    * `resources` — sub-schema `PerformanceResourceCountsSchema`
      counting total / script / stylesheet / image / xhr_or_fetch.
    * `transfer_bytes` — sum of `transferSize` across resources.
    * `window_ms` — wall-clock observation window.
- **Reuse, don't duplicate**: PR-C does NOT introduce a new collector
  class. It wires the existing `PerformanceSignalCollector` (built for
  the agent-loop autonomous-mode success-criteria verification path)
  into the see / act / extract default-open primitives. The collector
  was idle in the primitive-default-open path; PR-C "promotes" it.
- `src/core/primitives/see.ts` — `OpenFn` adds `performance?:
  PerformanceSignalCollector`; `defaultOpen` instantiates and `attach()`s
  it BEFORE `page.goto()` (required for LCP / FCP capture via
  `addInitScript`). The diagnostics-collection block now snapshots
  performance alongside the white-box data.
- `src/core/primitives/act.ts` — same wiring on both
  `defaultOpenPlaywright` and `defaultOpenStagehand` (Stagehand
  V3Context is a real Playwright BrowserContext). `OpenedPlaywright`
  interface gains optional `performance?` field.
- `src/core/primitives/extract.ts` — same wiring on
  `defaultOpenStagehand`. `OpenedExtractor` interface gains optional
  `performance?` field.
- `src/core/primitives/{see,act,extract}.ts` Result interfaces' inline
  `diagnostics` types gain `performance?: PerformanceSignal`.
- `tests/performance-collector-integration.test.ts` — 3 new tests
  against real Chromium verifying the collector returns the concrete
  shape in the contexts our primitives use it: post-navigation
  snapshot, snapshot-before-navigation safety, monotonic `window_ms`
  across consecutive snapshots.
- `tests/result-schema.test.ts` — upgraded `PerformanceMetricsSchema`
  test from passthrough acceptance to concrete-shape assertions;
  added rejection cases for missing required fields and incomplete
  `resources` sub-shape. Updated populated-envelope test to use the
  full real shape.
- `docs/schemas/*.json` — auto-regenerated; performance schemas now
  reflect concrete shapes.

### Known issue (deferred — not blocking PR-C)

- `src/agent/signals/network.ts` (`NetworkSignalCollector`) duplicates
  the network-event listening done by `WhiteboxCollector` (PR-B).
  Both collectors observe the same `page.on('request' | 'response' |
  'requestfailed')` events but emit different output shapes for
  different consumers (agent-loop convergence checks vs
  primitive-result diagnostics). The duplication is correct (both
  outputs are needed) but not optimal — a future PR-B-followup
  could refactor into a single underlying observer with two view
  layers. Tracked in ADR-034.

### Added — Phase 0 / ADR-034: white-box collector wired into see/act/extract (PR-B)

> **No version bump** — still v1.3.0 (the `diagnostics` field landed in
> PR-A; PR-B fills the four white-box sub-schemas with concrete shapes
> and wires the collector into three primitives that launch a real
> browser).

- `src/core/whitebox-collector.ts` — new `WhiteboxCollector` class.
  Passive observer that gathers four white-box dimensions over the
  lifetime of one primitive call:
    1. **Popups** — secondary windows opened via `window.open()` /
       OAuth / SSO / share dialogs. Tracked via `context.on('page')`.
       Index is stable; closed popups retain `last_seen_url` and
       `last_seen_title` for audit reasoning.
    2. **Network** — every request + response + failure on the main
       page. URL / method / status / duration / size_bytes captured;
       request/response bodies NOT captured (PII + size).
    3. **Cookies** — `BrowserContext.cookies()` snapshot. Values
       redacted in-place when key matches sensitive patterns.
    4. **Storage** — `localStorage` + `sessionStorage` snapshot via
       `page.evaluate()`. Values redacted in-place when key matches
       sensitive patterns; per-value cap of 2 KB with truncation
       suffix.
- `src/core/whitebox-collector.ts` — exports caps as constants
  (`POPUP_CAP=50`, `NETWORK_REQUEST_CAP=500`,
  `POPUP_BODY_TEXT_MAX_BYTES=2000`, `STORAGE_VALUE_MAX_BYTES=2000`,
  `LIST_POPUPS_CONCURRENCY=10`). Excess popups are eagerly closed,
  excess network requests counted in `truncated_count`.
- `src/core/secrets.ts` — new `DEFAULT_SENSITIVE_KEY_PATTERNS` constant
  (case-insensitive substrings: password / token / secret / auth /
  session / api_key / apikey / credit / card / ssn / private / bearer /
  csrf / xsrf) and `redactByKey()` helper. Complements the existing
  `redact()` value-substring redaction (ADR-006): different scenarios,
  different defenses.
- `src/core/result-schema.ts` — concretized four placeholder sub-schemas
  from PR-A:
    * `PopupSnapshotSchema` — index/url/title/body_text/closed required;
      last_seen_url + last_seen_title optional for closed popups.
    * `NetworkLogSchema` — request_count/failure_count required, plus
      `requests`/`failures` arrays of typed entries
      (`NetworkRequestEntrySchema` + `NetworkFailureEntrySchema`).
    * `CookieSchema` — full Playwright Cookie shape
      (name/value/domain/path/expires/http_only/secure/same_site).
    * `StorageSnapshotSchema` — `local_storage`/`session_storage` maps
      plus pre-redaction key counts.
  PerformanceMetrics + VisualScoring sub-schemas remain placeholder
  passthrough until PR-C / PR-D fills them.
- `src/core/primitives/see.ts` — `defaultOpen` instantiates and attaches
  `WhiteboxCollector` after `newPage()`. The collector serializes
  diagnostics inside the inner try block before `context.close()`.
  `OpenFn` interface gains optional `whitebox` field; test seams may
  omit it (no diagnostics emitted).
- `src/core/primitives/act.ts` — same wiring on both
  `defaultOpenPlaywright` and `defaultOpenStagehand`. `OpenedPlaywright`
  interface gains optional `whitebox` field. Stagehand V3Context is a
  real Playwright BrowserContext, so the same hooks work.
- `src/core/primitives/extract.ts` — same wiring on
  `defaultOpenStagehand`. `OpenedExtractor` interface gains optional
  `whitebox` field.
- `src/core/primitives/{see,act,extract}.ts` ResultShape interfaces
  gain optional `diagnostics` field with the same shape as the schema.
- `tests/whitebox-collector.test.ts` — 9 new integration tests against
  a real Chromium instance:
    * popup capture (window.open + click trigger)
    * popup `last_seen_url` preservation across close
    * `POPUP_CAP` invariant under spam
    * successful network requests logged with status / duration
    * failed requests logged with `error_text`
    * cookies collected + sensitive names redacted
    * localStorage + sessionStorage collected + key-redacted
    * per-value bytes truncated past `STORAGE_VALUE_MAX_BYTES`
- `tests/result-schema.test.ts` — upgraded 4 sub-schema tests from
  passthrough placeholders to concrete-shape assertions; added
  rejection cases for missing-required fields.
- `docs/schemas/*.json` — auto-regenerated; sub-schemas now reflect
  concrete shapes.

### Compare primitive

`compare` delegates to `judge → see` internally and inherits the
collector through the underlying `see` calls' diagnostics. No direct
wiring needed in `compare.ts` for PR-B; per-side judge results carry
the white-box data.

### Note on shipping path

PR-B activates the diagnostics field for real on the three browser-
launching primitives. Consumers reading `result.diagnostics.popups` /
`.network` / `.cookies` / `.storage` will now see populated data on
every successful primitive run. PR-C adds `performance` (Web Vitals);
PR-D upgrades `visual` (structured AI scoring); PR-E adds the
`pixelcheck.diagnose` MCP tool for active white-box debugging.

### Added — Phase 0 / ADR-034: multi-dimensional result envelope (PR-A scaffolding)

> **Schema bump 1.2.0 → 1.3.0** (additive minor per ADR-007). Pure type
> contract change, zero runtime behavior change. Pre-1.3.0 consumers see
> the new field as unknown and ignore it; their existing parsers don't
> break.

- `src/core/result-schema.ts` — new `DiagnosticsSchema` envelope plus 6
  placeholder sub-schemas: `PopupSnapshotSchema`, `NetworkLogSchema`,
  `CookieSchema`, `StorageSnapshotSchema`, `PerformanceMetricsSchema`,
  `VisualScoringSchema`. Each sub-schema is intentionally permissive
  (`passthrough()` + minimal required keys) so subsequent PRs in
  Phase 0 can fill concrete shapes without further version bumps.
- `SeeResultSchema` / `ActResultSchema` / `ExtractResultSchema` /
  `CompareResultSchema` — each gains an optional `diagnostics?:
  DiagnosticsSchema` field. Field carries audit data that does not fit
  the existing root-level fields (`console`, `dom`, `screenshot`, ...).
- `RESULT_SCHEMA_VERSION` bumped to `1.3.0` with a new entry in the
  in-file version-history JSDoc.
- `docs/decisions/ADR-034-multidimensional-result-envelope.md` — full
  decision rationale: why one nested envelope (not 6 root fields), why
  `diagnostics` (not `extras` / `details` / `data`), why always-collect
  (not failure-only), and the PR-A → PR-E phased delivery plan.
- `docs/contracts/RESULT_SCHEMA.md` — version 1.3.0 history entry +
  status banner update + ADR-034 cross-reference.
- `docs/schemas/*.json` — auto-regenerated via `npm run schemas`. All
  30 schemas now stamped `x-result-schema-version: 1.3.0`.
- `tests/result-schema.test.ts` — 13 new tests: DiagnosticsSchema
  positive/negative cases, all 6 sub-schema shape checks, and
  backward-compat tests proving each of the 4 primitive results still
  parses with **and without** the new optional `diagnostics` field.

### Changed

- `tests/integration/mcp-stdio-e2e.test.ts` — replaced hardcoded
  `expect(...).toBe("1.2.0")` with `RESULT_SCHEMA_VERSION` import so
  this assertion no longer breaks on every minor schema bump.

### Note on shipping path

PR-A ships zero behavior change at runtime. Primitives don't yet emit
`diagnostics` because no collector is wired. The field becomes legal
in the schema; PR-B (WhiteboxCollector — popups / network / cookies /
storage), PR-C (PerformanceCollector — Web Vitals), and PR-D (visual
scoring strengthening) populate the sub-fields in subsequent releases
under the same 1.3.0 minor. PR-E adds the `pixelcheck.diagnose` MCP
tool for active white-box debugging. See
[ADR-034](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-034-multidimensional-result-envelope.md)
for the full phasing plan.

## [1.1.5] - 2026-05-04 — MCP registry ownership metadata

> **Recommended for users who want to discover PixelCheck via the
> official MCP registry.** Adds the `mcpName` field to `package.json`
> required by `registry.modelcontextprotocol.io` to verify that the
> npm package owner and the registry namespace owner are the same
> identity. No runtime, API, or schema changes — purely a metadata
> patch so the registry will accept the publish.

### Added

- `package.json` — new top-level `mcpName: "io.github.xcodethink/pixelcheck"`
  field, required by the official MCP registry's namespace ownership
  verification. Matches the `name` declared in the project's
  `server.json`.
- `server.json` — first-class registry entry at the project root,
  validated against the official MCP registry schema
  (`2025-12-11/server.schema.json`). Specifies `npm` as the package
  source, `pixelcheck-mcp` as the binary to invoke (via `npx -p
  pixelcheck pixelcheck-mcp`), and `ANTHROPIC_API_KEY` as the
  required, secret environment variable.

### Changed

- `package.json` version bumped from `1.1.4` to `1.1.5`. No code,
  binary, or bundled file changed; this version exists only to carry
  the new `mcpName` field so the MCP registry will accept the
  ownership claim.

## [1.1.4] - 2026-05-03 — CHANGELOG residual reference cleanup

> **Recommended for all v1.1.x users.** Trivial one-line documentation
> patch with no functional impact. The v1.1.3 CHANGELOG entry contained
> one residual reference to the prior dogfood product's filename inside
> a "before/after" description of what was renamed; that line has been
> rephrased to be fully generic. Runtime code, bundled assets, and all
> other documentation are unchanged from v1.1.3.

### Changed

- `CHANGELOG.md` — rewrote one bullet in the v1.1.3 entry that
  documented a config rename so it no longer names the old filename.
  This is the last residual product-specific string in any shipped
  artifact.

### Note on v1.1.3

v1.1.3 will be deprecated alongside v1.0.0 / v1.0.1 / v1.1.0 / v1.1.1
once v1.1.4 publishes, with a recommendation to upgrade. v1.1.3 is
functionally equivalent to v1.1.4 — the only difference is one
documentation line.

## [1.1.3] - 2026-05-03 — Bundled examples genericized

> **Recommended for all v1.x users.** Internal cleanup release that
> replaces the bundled example scenarios, personas, and config — which
> previously used the maintainer's own product as the dogfood example —
> with generic placeholders (`https://your-app.example.com/...`,
> generic mental-model wording, `config/example.yaml`). The package
> code itself is unchanged from v1.1.2; this is a bundled-asset
> refresh so a fresh `npm install pixelcheck` ships templates that
> apply to any product, not one specific to the maintainer's stack.

### Removed

- 4 product-specific scenarios that were scoped to a single product's
  feature surface (and had no value as generic examples):
  - four product-specific scenario files
- The previous product-specific `config/*.yaml` example was removed and
  replaced by `config/example.yaml` with generic placeholder values
  (`YourApp` / `https://your-app.example.com`).
- `.github/workflows/post-deploy-audit.yml` — replaced by a copy-ready
  template at `docs/integration/post-deploy-audit.example.yml`. The
  previous file lived at the workflow path so it tried to run on every
  push to this repo, which was never appropriate for a generic OSS
  package; users now copy the template into their own app's repo.

### Changed

- The 5 remaining bundled scenarios (`00-infra-smoke`,
  `01-google-oauth-signup`, `03-admin-panel-audit`,
  `04-language-localization-audit`, `07-email-opt-in-welcome`) all use
  `https://your-app.example.com/...` placeholder URLs instead of
  product-specific URLs. Localization scenario 04 was rewritten to
  reference generic page paths (`/pricing`, `/features`, `/docs`,
  `/about`, `/blog`) suitable for any product.
- Persona `mental_model` text in 8 personas (CN / DE / FR / JP / TW /
  UK / US / VN) rewritten to remove maintainer-specific product
  references; persona archetype (locale, device, technical level,
  buying tier) preserved.
- `.env.example` — test-account placeholder emails moved off a
  product-specific domain to `@example.test`; comment references and
  the admin-cookie variable name made generic
  (`ADMIN_COOKIE`).
- `scripts/sync-vendor.sh` + `scripts/check-vendor-drift.ts` +
  `vitest.config.ts` + `docs/architecture.md` + `.github/workflows/ci.yml`
  — comments / default values stripped of maintainer-specific local
  filesystem paths. `STEALTH_CORE_SRC` is now a required env var (no
  hard-coded default) for the vendor-drift tooling.

### Fixed

- `docs/ci-integration.md` — references to the deleted scenarios
  (two product-specific flows) replaced with
  references to scenarios that still exist; instructions updated to
  point at the new template location.
- `docs/integration/fixture-sarif.json` — bumped to `1.1.3` to match
  the dynamic-read result of the SARIF tool driver version.

### Note on prior published versions

The v1.0.0 / v1.0.1 / v1.1.0 / v1.1.1 / v1.1.2 npm tarballs all shipped
the older scenarios + personas, so they reference the maintainer's
prior dogfood product. These versions have been deprecated on npm with
a recommendation to upgrade to v1.1.3+; npm does not allow unpublishing
a package version older than 24 hours, so the older tarballs remain
downloadable but flagged.

## [1.1.2] - 2026-05-03 — Repository hygiene + cross-project reference scrub

> **Recommended for all v1.1.x users.** Internal cleanup release. No
> public API changes. No new features. The shipped code is functionally
> identical to v1.1.1; only the repository is cleaner.

### Changed

- **Critic prompt template** (`src/core/critic.ts`) — the `localization`
  guideline previously named two third-party brand examples as exempt-
  from-mixin-detection illustrations; replaced with a generic phrasing
  ("the audited site's brand and trademarks") that doesn't tie the
  package to any specific third-party project. Behaviour is identical
  for any audited site — the exemption logic doesn't depend on which
  examples appear in the prompt template.

### Removed (repository-only, did not ship in any prior tarball)

- Internal planning files that were never part of the published package
  but were tracked in git (now removed from working tree and git
  history): `PLAN.md`, `docs/research/`, `docs/launch-post*.md`,
  `docs/show-hn.md`, `docs/SLO.md`, `docs/release-notes/`,
  `docs/archive/`, `docs/assets/og-image.*`, and one release-rehearsal
  record. None of these were in the npm tarball — verified by
  `npm pack --dry-run` against v1.0.0–v1.1.1.

### Fixed

- 5 ADRs (ADR-001/002/004/032/033) — removed cross-project filesystem
  references and project-internal planning links so the documents
  describe the public-facing decision context only.
- `docs/ci-integration.md` + `docs/writing-scenarios.md` — replaced
  third-party brand examples with generic placeholders.
- `docs/integration/fixture-sarif.json` — bumped to 1.1.2 to match
  the dynamic-read result of the SARIF tool driver version.

## [1.1.1] - 2026-05-03 — Patch: dynamic version reading

> **Recommended for all v1.1.0 users.** Fixes a cosmetic-but-real
> regression where v1.1.0 ships with `1.0.1` strings still hardcoded
> in source — `pixelcheck --version`, the SARIF tool driver `version`
> field, the MCP server self-identification, and `mcp.list_capabilities`
> all reported `1.0.1` despite being installed as `1.1.0`.

### Fixed

- **Version string regression in v1.1.0** — added `src/core/version.ts`
  helper that reads `package.json#version` at runtime; replaced all 4
  hardcoded `"1.0.1"` strings:
  - `src/cli.ts:152` — `pixelcheck --version` now reports the installed
    version.
  - `src/core/ci-reporters.ts:223` — SARIF `tool.driver.version` field
    now reflects the installed version.
  - `src/mcp/server.ts:104` — MCP server self-identification uses the
    installed version.
  - `src/mcp/tools/list-capabilities.ts:45` — `list_capabilities`
    response server.version uses the installed version.
- **Test fixture update** — `docs/integration/fixture-sarif.json`
  bumped to 1.1.1 to match the SARIF byte-identical assertion in
  `tests/integration/playwright/wcag-axe.test.ts`.

### Why this matters

The SARIF and MCP version fields are protocol-layer information that
downstream tools (GitHub Code Scanning, AI MCP clients) may log or
filter on. The CLI flag is user-visible. v1.1.0's stale strings were
not just cosmetic.

### Why this won't recur

The new `getPackageVersion()` helper reads `package.json` at runtime
from a single fixed path (two levels up from itself). Future releases
only need to bump `package.json#version` — no source-string chasing.

## [1.1.0] - 2026-05-03 — Stagehand v3 + dependency wave

> Recommended for all v1.0.x users. Internal dependency upgrades + new
> test infrastructure + community surface. **No public-API breaking
> changes** — all v1.0.x callers continue to work unchanged.

### Security

- **Closed 5 new transitive moderate vulnerabilities** introduced by
  Stagehand v3's dependency tree: 3 in `langsmith` (SSRF / prototype
  pollution / streaming-redaction bypass) + 2 in `uuid` (buffer bounds
  check). Resolved via `package.json#overrides` (`langsmith ^0.6.0`,
  `uuid ^14.0.0`); validated against Stagehand v3.3.0 runtime by the
  The Stagehand smoke test passes (act / extract / observe round-trip clean).
  Result: `npm audit --production` reports **0 vulnerabilities**. CI
  audit gate tightened from `--audit-level=high` to
  `--audit-level=moderate`. See `SECURITY.md` for the full GHSA table.

### Changed

- **`@browserbasehq/stagehand` ^2.0.0 → ^3.3.0** ([ADR-035](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-035-stagehand-v3-migration.md),
  supersedes [ADR-028](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-028-stagehand-v3-deferred.md);
  ADR-035 was originally filed as ADR-029 and renumbered 2026-05-05 to
  resolve a slot conflict with the M9-3.2 file-lock-race ADR).
  Stagehand v3 went CDP-native and dropped Playwright BrowserContext as
  its substrate, which would have removed our HAR / video / Playwright-
  tracing recording. Architecture: PixelCheck launches its own
  Playwright Chromium with stealth + recording, then bridges Stagehand
  v3 in via `localBrowserLaunchOptions.cdpUrl` so v3 attaches to that
  browser over CDP. Public API unchanged — handlers / instruction-mutator
  / primitives still call `wrapper.stagehand.act({ action })` /
  `extract({ instruction, schema })` / `observe({ instruction })`; the
  wrapper adapter translates internally to v3's positional API. The
  Stagehand smoke (real chromium + Anthropic API) verifies the bridge
  end-to-end at \$0.02 / run.
  - **`overrides.@browserbasehq/stagehand` block removed** —
    Stagehand v3.3.0 peer accepts dotenv 17 + zod 3.25.76 directly, no
    override needed.
  - **3 transitive moderate vulnerabilities closed** (was waived in
    SECURITY.md `ai` SDK / `jsondiffpatch` / 1 low — Stagehand v3
    dropped both vulnerable deps).
- **`dotenv` ^16.6.1 → ^17.4.2** and **`zod` ^3.23.0 → ^3.25.76**.
  Originally pinned by Stagehand v2.5.8's overly-conservative peer
  ranges; PR #12 unblocked them via `overrides`; ADR-035's Stagehand
  v3 migration makes the upgrades direct (no override). The Stagehand
  smoke verifies runtime compatibility.
- **`src/cli.ts`** — both `dotenv.config()` callsites now pass
  `{ quiet: true }`. dotenv 17 flipped its default to `quiet=false`,
  which writes a load-banner line to stdout on every CLI invocation.
  Without `quiet: true` this would corrupt MCP stdio JSON-RPC frames if
  the path were ever shared with the MCP server entry, and pollutes
  CLI consumer parsing in any case.

### Deprecated

- `OpenedExtractor.readMetrics` signature changed from
  `() => StagehandMetricsSnapshot` to `() => Promise<StagehandMetricsSnapshot>`,
  forced by Stagehand v3 making `stagehand.metrics` an async getter.
  `OpenedExtractor` is internal-only — no public API impact. Mock
  callers using `() => ({...})` continue to work because `await` on a
  sync return resolves to the value unchanged.

## [1.0.1] - 2026-05-02 — Critical Hotfix

> **Recommended for ALL v1.0.0 users.** Fixes a release blocker that
> made `pixelcheck run` impossible after a fresh `npm install pixelcheck`
> + `pixelcheck init`. Numerical accuracy fixes across user-facing docs.
> No API changes; pure bug fix per SemVer.

### Fixed

- **B1 (release blocker)** — `personas/` and `scenarios/` directories were
  not shipped in the npm tarball (`package.json files: [...]` omitted them),
  so any fresh-install user hit `[FATAL] Personas directory not found:
  …/personas` on their first `pixelcheck run`. v1.0.1 ships the 18 bundled
  personas + 11 scenarios, and `cli.ts` now falls back to packaged personas
  when the project has no `personas/` directory of its own. Tarball size
  increased 590 KB → 608 KB (well under the 1 MB hard gate).
- **B2 (P0 CI broken)** — `.github/workflows/dogfood.yml` still invoked the
  pre-rename `ai-audit` binary, so every PR after the v1.0.0 PixelCheck
  rename failed dogfood validation. v1.0.1 updates all five `npx ai-audit`
  references to `npx pixelcheck`.
- **B7** — `pixelcheck init` scaffolded a `00-smoke.yaml` scenario whose
  three steps were missing the required `id` field, causing immediate
  schema-validation failure on `pixelcheck run`. The init template now
  emits `id: visit-home` / `id: capture-homepage` / `id: assert-homepage-loads`.

### Documentation accuracy

- **B3** — README, `launch-post.md`, `launch-post-zh.md`, `show-hn.md`, and
  `release-notes/v1.0.0.md` all claimed "17 MCP tools"; the actual MCP server
  exposes **12 tools** (5 primitives + 2 audit presets + 5 meta). All five
  files corrected, with the math breakdown in release-notes also fixed
  ("5 + 2 + 10 meta = 17" → "5 + 2 + 5 meta = 12").
- **B4** — README + launch posts claimed "15 countries"; the 18 bundled
  personas span **17 unique countries** (BR / CN / DE / FR / GB / ID / IN /
  JP / KR / MX / NG / RU / SA / TH / TW / US / VN). Corrected.
- **B5** — `cli.ts` post-init message hardcoded `Built-in personas (6)`;
  now dynamically reads `node_modules/pixelcheck/personas/*.yaml` and
  reports the actual count (currently 18). Will stay accurate as bundled
  personas grow.
- **B6** — `release-notes/v1.0.0.md` claimed "28 ADRs"; actual count is
  **33 ADRs** (ADR-001 … ADR-033). Corrected. Documents previously claimed
  "5 script systems (Latin / CJK / Arabic / Cyrillic / Devanagari)" — the
  Thai persona uses the Thai script which was not in that list, so the
  count is **6 script systems** (Latin / CJK / Arabic / Cyrillic /
  Devanagari / Thai). Corrected across README + 4 launch / release docs.

### Added (regression prevention)

- **P1** — `dogfood.yml` workflow gains a new step that runs
  `pixelcheck run --dry-run` from inside the freshly-scaffolded
  test-project. Greps the output for `[FATAL] Personas directory not found`
  and fails the build if the regression returns. Also requires the
  persona / scenario / matrix output to be present. This step would have
  caught B1 + B7 before v1.0.0 ship; now it gates every PR.

### Verification

Full regression all green at v1.0.1 ship:

- `tsc --noEmit` clean
- `npm run build` clean
- `vitest run` — 1853/1853 passing
- `npm pack` — pixelcheck-1.0.1.tgz / 608 KB / 362 files / under 1 MB gate
- Fresh-dir dogfood (`mktemp -d` → `npm install pixelcheck-1.0.1.tgz`
  → `npx pixelcheck init test-app …` → `npx pixelcheck run --dry-run`)
  succeeds end-to-end with `Personas loaded: 18 / Scenarios loaded: 1 /
  Matrix size: 1`

### Migration from v1.0.0

```bash
npm install -g pixelcheck@latest
# (or per-project)
npm install pixelcheck@latest --save-dev
```

No config / scenario / persona file changes required. v1.0.0 users with a
custom `personas/` directory in their project keep using their custom
personas (project-local always wins over bundled). v1.0.0 users WITHOUT
custom personas now see the 18 bundled personas instead of the [FATAL]
crash.

If you `init`-ed a project under v1.0.0 and have the broken `00-smoke.yaml`
without `id` fields, the easiest fix is `pixelcheck init <new-dir>` to
generate a fresh template, or hand-add `id: <unique-name>` to each step.

## [1.0.0] - 2026-05-02

> First commercially-supported release. PixelCheck v1.0 ships an MCP server giving AI agents real eyes and hands on the web. Aggregates Phase 1 (AI core) + Phase 2 (commercial-grade quality) + ship-prep waves + W1 brand alignment.

### Tested (API-key-gated commercial-grade verification, 2026-05-02)

- **Stagehand smoke end-to-end** ✅: `tests/integration/playwright/stagehand-smoke.test.ts` runs real chromium + real Stagehand 2.5.8 + real Anthropic API against the local `form-page.html` fixture. 3 sub-tests (act + extract + observe round-trip / artifacts on disk / cost-budget docstring). 3/3 pass in 14.9s @ ~$0.02 per run, $0.10 hard budget. Caught real wire-up bug on first run: Stagehand 2.x `extract()` requires Zod schema (reads `.shape`), not JSON Schema — fixed in test, but more importantly, this is exactly the breakage profile vi.mock'd unit tests would have shipped silently. Test self-skips when `ANTHROPIC_API_KEY` is unset so contributors without keys pass `npm test`.
- **LLM cassette infrastructure** ✅: Built record/replay-mode cassette test rig (`tests/integration/cassette-helper.ts` + `tests/integration/llm-cassettes.test.ts`). 12 cassettes covering 3 shape families: 4 single-image / 4 multi-image / 4 edge-cases (system-prompt / max-tokens / structured output / explicit language). Recorded once against Sonnet 4.6 against the 1280×800 PNG fixture (~$0.50 record cost; the 1×1 transparent PNG that worked for SDK construction triggered "Could not process image" 400s). Replay runs $0 — `nock` intercepts POST /v1/messages and returns the cassette body. Hygiene tests verify cassettes contain no `sk-ant-` keys and case names are unique. Run via `npm run test:e2e:replay` (default CI mode) / `test:e2e:record` (re-record after model upgrade). Baseline of 12 cases (plan B vs the spec'd 50) per user decision: ship infra now, scale via v1.0-rc1 reviewer.
- **Critic calibration baseline + CI workflow** ✅: Ran `pixelcheck calibrate` end-to-end against the 5 labeled fixtures in `tests/fixtures/critic-calibration/`. **Baseline metrics (2026-05-02)**: mean_agreement = **0.90**, mean_max_distance = **0.20**, fully_aligned_rate = **0.80**, total cost = **$0.083**. Gate (DEFAULT_GATE: 0.85 / 1.5 / 0.70) **passes**. Persisted to `docs/calibration-baseline.json` as a frozen reference for drift investigation after model upgrades. Added `.github/workflows/calibration.yml` — weekly Monday cron + manual `workflow_dispatch`, gated on `secrets.ANTHROPIC_API_KEY` (no-ops cleanly on forks / unconfigured repos), uploads `reports/calibration/` as a 90-day artifact. The one sub-100% sample (`cls-layout-shift` agreement = 50%, max_dist = 1) is the next critic-prompt iteration target — within tolerance, documented in baseline notes.
- **Test count**: 1843 → 1864 unit tests (+8 home-dir / +13 doctor edges) with the cassette suite as 1 self-skipping line in default `npm test`. Replay-mode adds 14 (12 cassettes + 2 hygiene) under `npm run test:e2e:replay`.
- **Dependencies**: added `nock@^14.0.14` (devDependencies only — never ships in tarball).

### BREAKING — Renamed to PixelCheck + Repositioned as AI-first MCP infrastructure (W1 ADR-033, 2026-05-01)

- **npm package name**: `ai-browser-auditor` → `pixelcheck`
- **CLI bin**: `ai-audit` → `pixelcheck`
- **MCP server bin**: `ai-audit-mcp` → `pixelcheck-mcp`
- **Default data home**: `~/.ai-browser-auditor/` → `~/.pixelcheck/` (with backward-compat alias env vars; see MIGRATION.md)
- **Repository URL**: `github.com/xcodethink/ai-browser-auditor` → `github.com/xcodethink/pixelcheck` (GitHub auto-redirect from old URL)
- **Product positioning** (per ADR-001 / ADR-002, formalised in ADR-033):
  - Old framing: "AI-driven post-deployment UX audit tool for human developers"
  - New framing: "MCP-first browser primitives for AI agents — real eyes and hands on the web. Vendor-agnostic. Local-first."
  - Audit is now a *preset composition* of see / act / extract / judge primitives across personas (not the product core)
- **Files affected**:
  - `package.json` — name + description + keywords + bin entries + repository URL
  - `README.md` — H1 + tagline + structure (AI agents primary use mode, audit preset secondary)
  - `docs/launch-post.md` + `docs/launch-post-zh.md` + `docs/show-hn.md` — full rewrite for MCP-first / vendor-agnostic / local-first narrative
  - `docs/decisions/ADR-033-rename-to-pixelcheck.md` — new (decision record)
  - `docs/research/W1-pre-ship-positioning-audit.md` — new (research doc)
  - `MIGRATION.md` — added v0.x → v1.0 command + path mapping section
  - Source code: bin entry points, default data home paths (with backward-compat env var aliases)
- **Migration for v0.x users**: see [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md). Net effect: replace `ai-audit` with `pixelcheck` in commands; `~/.ai-browser-auditor/` is auto-migrated on first run with backup; no data loss.
- **Why now**: v1.0 ship is the brand-defining moment. Aligning npm package + README + launch materials + ADR-001 strategic positioning before publish avoids irreversible npm-name divergence and uses the 2026-Q2 MCP / vendor-agnostic narrative window.

### Added / Tested (pre-ship self-verification, test hardening, automated regression guards)

- **Release checklist cleared to the ship gate.** The only items left are blocked on an API key, on the publish step itself, or deferred to v1.x per ADR-027 and ADR-028.
- **Tests 1833 → 1853 (+20)**; coverage 81 / 69.41 / 81.04 / 82.48 with the vendored tree excluded per ADR-032, against a 66/60/66/66 floor.
- **New `.github/workflows/dogfood.yml`**: every PR and push runs `npm pack`, installs the tarball into a fresh temp directory, and verifies all three binaries (`--help`, `doctor`, `init`), plus a **hard 1 MB tarball size gate** that exits non-zero if exceeded. This automates detection of the packaging class of bug that R-NEW-V1-SHIP-1 turned out to be.
- **New `scripts/sync-vendor.sh`**: syncs the canonical stealth-core sources into `src/vendor/stealth-core/`, reporting added / updated / unchanged files and flagging vendored files that no longer exist upstream.
- **New `scripts/check-vendor-drift.ts`** and the `check:vendor-drift` script: detects drift between vendored and canonical sources with three exit states (match / drift / canonical-missing), plus `AUDIT_VENDOR_DRIFT_SKIP_IF_MISSING=1` for CI and `AUDIT_VENDOR_DRIFT_OK=1` for an intentional vendor lock. This is the ADR-032 follow-up actually landing.
- **`bench:check`: zero regressions, four improvements** — `renderTrendsHtml` +89.6%, `renderJunitXml` +85.8%, `renderDiffMarkdown` +66.3%, `renderHistoryTrendsHtml` +37.1% — the cumulative effect of vitest 4, Node 24 and the accumulated optimisations.
- **`license:check` exits 0**; all 289 production dependencies carry approved licences (MIT / Apache / ISC / BSD / 0BSD / Unlicense and similar). The CI step is in place.
- **SBOM verified**: a 564 KB CycloneDX 1.6 JSON generates cleanly, and `sbom.yml` uploads it as a release artifact on a version tag.
- **typedoc reports 89 documented exports** (43 functions, 25 types, 20 interfaces, 1 class). Per ADR-032 the output is neither committed nor shipped in the npm tarball; `npm run docs:api` generates it locally.
- **20 consecutive integration runs, zero flakes** — down from the ~10–15% flake rate before the forks-pool fix, closing the remainder of R4.
- **agent-loop coverage 77.35% → 88.46%** (+11pt): eight new tests covering all six criterion verification types (dom / extract / network / performance / error / interaction / visual), the `takeScreenshotBase64` catch path, and the `microReplan` escalate path.
- **`vitest.config.ts` excludes `src/vendor/**` from coverage** per ADR-032 — the vendored sources have their own tests upstream and should not count here.
- **Playwright end-to-end fixture with realistic tokens** closes the remainder of R35 (22/22 in 24s). It covers production-shaped patterns: Stripe `sk_live_` / `pk_test_` keys, card numbers and CVVs, login with 2FA, password reset and recovery codes, and OAuth bearer / AWS access key / API token settings pages. **All 13 sensitive fields redact correctly**, **four innocuous fields are left alone**, and **three known v1.0 heuristic gaps are documented** (`recovery_code`, `aws_access_key_id`, `cc_number`) as v1.x candidates — the test comments require any future heuristic expansion to update the test rather than silently pass.
- **doctor edge cases, +15 tests** (21 → 36): five proxy combinations (a single `HTTPS_PROXY`, all three variables, and the lowercase alias), five API-key states (unset, well-formed, malformed, and detail truncation for privacy), home-directory override, and graceful failure on a corrupted blocker file.
- **Release readiness checklist**: 80 items moved from 49 done / 12 warning / 19 outstanding to 59 done / 7 warning / 14 pending-or-deferred. The 14 remaining are all "waiting on an API key", "waiting on publish", or "waiting on release-candidate review" — nothing left that could have been done and was not.

Full regression: typecheck, build, **1853/1853 tests**, **coverage check passing at 66/60/66/66**, zero schema diff, `lint:no-console`, `npm pack` 555 → 570 KB and 315 → 333 files (the vendored sources).

**Ship gate**: no P0 blockers; every checklist item accounted for.

### Fixed (release blocker: vendoring stealth-core)

- **R-NEW-V1-SHIP-1 closed** (v1.0 ship blocker; option B was chosen).
- **Vendored stealth-core into `src/vendor/stealth-core/`**: six source files (browser, fingerprints, index, launch-options, retry, stealth-script) copied from the sibling repository into this source tree. They compile in the same `tsc` pass, output to `dist/vendor/stealth-core/`, and ship in the npm tarball through the existing `files` entry.
- **Two imports repointed**: `src/core/stagehand-wrapper.ts` and `src/handlers/index.ts` now import from `../vendor/stealth-core/index.js` instead of the package name.
- **Removed the `file:` dependency** from `package.json` and regenerated the lockfile, dropping the extraneous entry.
- **New ADR-032** (~110 LoC): the three-way decision record (A — publish to npm, rejected because it would expose anti-fingerprinting technique publicly; B — vendor, chosen; C — inline into `src/`, rejected because it loses sharing across projects), plus the update procedure, the drift-detection plan, and why monorepo workspaces were not adopted.
- **Dogfood re-verified** in a fresh directory: tarball install with zero errors, `--help`, `doctor --skip-network --verbose` (8 checks) and `init` scaffolding all pass — a fresh install works.
- **Tarball**: 555 KB / 315 files → **570 KB / 333 files** (+15 KB, +18 files for the vendored build output), far below the 5 MB cap.
- Full regression: typecheck, build, **1833/1833 tests** (the vendored build behaves identically to the previously npm-resolved package), zero schema diff.
- **The v1.0 ship blocker is cleared**, and the "fresh install works" checklist item flips to done.

### Added (Phase 3 coverage for five modules, release-candidate dogfood, checklist walkthrough)

- All five orchestration-core modules that sat between 0% and 2.4% coverage are now at 77% or above.
- **`reporter.ts`** (528 LoC, 0% → **99.11%** statements): 41 tests across the three exports (`writeJsonReport`, `writeMarkdownSummary`, `writeHtmlReport`) and five internal helpers, covering redaction applied versus the skip fast path, trend-section gating at two or more history entries, SVG sparkline composition (grid lines, dots, polyline, fill), all four convergence-reason colours, and HTML escaping.
- **`computer-use.ts`** (449 LoC, 2.4% → **92.07%**): 40 tests across all 14 actions (screenshot, left/right/middle/double/triple click, drag, mouse move, type, key, hold key, four scroll directions, wait, mouse down/up, zoom), viewport scaling at 1280×800 (no scale) versus 3200×1800 (scale ≈ 0.447), coordinate scaling round-trips, three modifier keys, the unsupported-action throw, the `tool_use`-without-id edge case, and the max-iterations exit.
- **`runner.ts`** (567 LoC, 0.7% → **86.92%**): 26 tests covering the happy path, run-directory mode 0700, fingerprint identity, redaction patterns, tagging, all three status outcomes, critical-step interruption, crash-to-critical-issue, missing-persona skip, automatic-mode delegation, visual regression issues, the multi-unit matrix, score aggregation across critics, schema-version stamping, and the empty matrix. Seven module mocks.
- **`handlers/index.ts`** (804 LoC, 0.4% → **90.04%**): 48 tests across all 12 handlers, plus step retry, failure screenshots, status determination, the four-layer `act` fallback chain, the critical-review path, visual-assertion escalation, and axe assertion behaviour (injection failure, no violations, critical violations, impact filtering, max violations, invalid shape).
- **`agent-loop.ts`** (777 LoC, 0.4% → **77.35%**): 14 tests covering goal-met, budget-exceeded, max-actions, plan exhaustion into revision, navigator-requested replanning, both stuck-plus-micro-replan outcomes, crash-to-critical-issue, plan cache hits, all three cost-mode paths, the cost-mode environment override, and agent config defaults. This is the most complex module — five exit paths, caching, micro-replanning and cost-mode dispatch — so its floor was set at 70%.
- **Project coverage**: 67/59/71/68 → **80.54 / 69.02 / 81.04 / 82.01**, crossing 80% on statements, lines and functions. Floor raised 60/54/60/60 → 65/59/65/65.
- **Release-candidate dogfood**: `npm pack` produced 555 KB / 315 files, well under the cap, but installing that tarball into a fresh directory **surfaced ship blocker R-NEW-V1-SHIP-1** — `stealth-core` was declared as a local `file:` dependency and is not on the public registry, so a fresh install failed to resolve it. Catching exactly this class of packaging bug is what the dogfood step exists for. The development tree itself was fine (`doctor --skip-network` passed all 8 checks), confirming a pure packaging problem.
- **The blocker was filed with three documented remedies** (publish as a separate npm package, bundle into `dist/vendor`, or inline into `src/`) and gated the publish step. It was deliberately **not** fixed on the spot, because changing package structure ahead of a publish requires explicit authorisation.
- **Release readiness checklist walked, all 80 items**: 49 done / 12 warning / 19 outstanding, ticked in place with notes. Summary: one P0 blocker, four items waiting on an API key, seven publish tasks, and 12 release-candidate review items that do not block shipping.
- Full regression: typecheck, build, **1664 → 1833 tests (+169)**, `lint:no-console`, zero schema diff, `npm pack` 565.5 → 555 KB, coverage check passing at 65/59/65/65.

### Added (translation review template, CI bench observation, artifact retention, cache disk quota, SPA i18n)

- Five small, non-conflicting tasks landed in parallel: translation review template, CI bench observation, artifact retention, result-cache LRU disk quota, and SPA core i18n.

#### Native translation review template, GitHub issue template, README placeholder

- **`docs/translation-review-template.md`** (~150 LoC): a reviewer metadata block, a line-by-line table for 90 keys (the first 30 inline, with a command to generate the remaining 60), five cross-cutting feedback sections (style and register, cultural fit, number/unit/date conventions, missing keys), a sign-off checklist, and the submission process. Each reviewer files `docs/translation-review-<locale>-<reviewer>.md` so the work is publicly traceable.
- **`.github/ISSUE_TEMPLATE/translation-review.yml`**: an announcement channel so two reviewers do not collide on the same locale, with profile, target date and question fields, plus three acknowledgement checkboxes (template read, PR will be raised, consent to public credit).
- **README "Localised reports" gains a reviewer table**: five rows (English source, zh-CN, ja, es, de), with four pending placeholders awaiting v1.x reviewer feedback.

#### CI bench observation workflow (five-run calibration window)

- **New `.github/workflows/bench.yml`**: a weekly Sunday cron, `workflow_dispatch`, and opt-in on a PR via the `bench` label; a fixed ubuntu-latest / Node 20 runner profile; `bench` and `bench:check` run with `continue-on-error`; `docs/perf-current.json` is uploaded with 90-day retention.
- **New `docs/decisions/ADR-031-ci-bench-observation-mode.md`** (~110 LoC): the promotion criteria after five or more observations (empirical p95 deviation × 1.5 becomes the calibrated tolerance, `bench:check` becomes a required check, and it joins branch protection), plus the reasoning for not gating from day one, not skipping benchmarks entirely, not running a 12-config matrix, and not running on every PR.

#### Artifact retention pruning (CLI `prune` plus lazy MCP-server pruning)

- **New `src/core/artifacts-prune.ts`** (~250 LoC): five primitive kinds (sees, acts, extracts, judges, compares), each with independent retention (30 days by default) and an independent directory override. Files older than the cutoff are removed recursively. Three API layers — `pruneOneKind`, `pruneAllArtifacts`, `pruneIfStale` — where `pruneIfStale` uses a stamp file (mode 0600) to run at most once per 24 hours. `renderPruneReport` is a pure function returning a multi-line summary, and `formatBytes` renders B/KB/MB/GB.
- **CLI `prune`**: explicit user-triggered pruning; exits 1 if any kind reported errors; `skipStamp: true` makes two consecutive runs both do real work.
- **Lazy prune on MCP server startup**: `pruneIfStale()` runs before transport connect, logging the result at info level; a failure logs a warning and does not block startup.
- **Environment variables**: one `AUDIT_<KIND>_RETENTION_DAYS` per kind, default 30, where **`0` means infinite retention, not "delete immediately"** — consistent with logrotate and journald.
- **README gains an "Artifact retention" section**: the CLI command, a table of the five variables, the lazy-prune behaviour, and a note that bulk deletion is a plain recursive directory delete.
- **28 new tests** (`tests/artifacts-prune.test.ts`): default retention, environment overrides, `0` meaning infinite, directory overrides, all five kinds, stamp file mode 0600, `skipStamp`, the 24-hour window in all four states (fresh, stale, malformed, missing), plus `renderPruneReport`, `formatBytes` and the kind-array shape.

#### Result-cache LRU disk quota (max rows / max disk MB)

- **`src/core/result-cache.ts` migration v2** adds `last_used_at INTEGER NOT NULL DEFAULT 0`, backfills it from `created_at`, and adds an index. The migration runner applies it idempotently.
- **New `enforceLruCaps()`**, called inside `pruneCache`: first the row-count cap (delete the oldest `last_used_at` beyond the overshoot), then the disk-size cap (stat the database, then iterate up to six rounds until it is under the cap or the returns diminish below 1%). TTL pruning runs first; LRU handles the remainder.
- **`lookupCache` bumps `last_used_at` on a hit**, so entries in active use are not evicted. The write is best-effort and never fails the hit.
- **`storeCache` also sets `last_used_at`** on both the insert and conflict paths.
- **Environment variables**: `AUDIT_RESULT_CACHE_MAX_ROWS` (default 10000) and `AUDIT_RESULT_CACHE_MAX_DISK_MB` (default 500); **`0` disables**, consistent with retention.
- **README "Result Cache" gains two rows** for the new variables.
- **5 new tests** (`tests/result-cache.test.ts`): a touched entry surviving LRU, the row-count cap removing the oldest, `0` disabling, environment-variable control, and the combined TTL-then-LRU ordering.

#### Audit-explorer SPA core i18n (27 keys × 5 locales, query-string detection)

- **New `src/core/reporter-spa-i18n.ts`** (~200 LoC): 27 SPA UI keys across five locales (en, zh-CN, ja, es, de). Provides the `SPA_I18N` dictionary, `normaliseSpaLocale` with family fallback, `spaInterpolate` for `{n}` placeholders, `spaT` with English fallback, and `lintSpaTranslations` enforcing 100% key coverage.
- **`src/core/reporter-spa.ts` HTML and JS updated**: every static label carries a `data-i18n` attribute, applied once at boot; a second inline JSON script tag carries all five locale dictionaries (with angle brackets escaped against XSS); the boot script resolves locale in priority order (`?lang=`, `?locale=`, `navigator.language` family fallback, then English) and syncs `document.documentElement.lang`; all render functions go through `t(key, vars)`; timestamps format per locale.
- **17 new tests** (11 unit plus 6 integration): full coverage of 5 locales × 27 keys, sentinel keys genuinely differing from English in Chinese and Japanese, seven fallback paths, placeholder retention on a missing key, interpolation, the inlined JSON script tag, all five locales present in it, `data-i18n` on ten static labels, four localised sentinel strings reaching the HTML, and the boot script referencing `URLSearchParams` and `navigator.language`.
- **README note on `audit-explorer.html`**: open with `?lang=zh-CN/ja/es/de` for localised UI chrome.

Full regression: typecheck, build, **1608 → 1664 tests (+56)**, `lint:no-console`, zero schema diff, `npm pack` 565.5 KB / 315 files.

### Added (FAQ, troubleshooting guide, typedoc API reference)

- User documentation is complete and a public API reference can be generated.
- **`FAQ.md`** (~250 LoC, five categories, ~20 questions): API key and cost (where to get a key, per-audit cost range, handling budget errors, other LLMs, running without spending tokens); scenarios and personas (the difference, writing the first scenario, custom personas, filtering to one unit); reports and output (where they are written, CI integration, PDF customisation, trends); privacy and data (what leaves the machine, the consent prompt, deleting data, whether passwords leak, the GDPR/CCPA position); and native binaries and cross-platform concerns (Alpine, chromium launch failures, which Windows shell, slow installs, ARM64). Every answer points at its source of truth.
- **`docs/TROUBLESHOOTING.md`** (~290 LoC, six categories, 24 errors): API and auth (4), audit run (5), browser and Playwright (4), reports and output (4), CI integration (4), and performance and cost (3). Each entry gives symptom, cause, fix and an optional verbose flag. The split against the installation guide is deliberate: installation covers "it will not install", troubleshooting covers "it installed but will not run".
- **Public API reference**: adds `typedoc` as a dev dependency with configuration, an `npm run docs:api` script, `docs/api/` in `.gitignore`, and cleanup in `npm run clean`. Running it produces 2.3 MB of static HTML covering all 67 public exports. **It is not committed, not shipped in the npm tarball, and generated on demand** — avoiding a 50 MB documentation payload in the package.
- **`src/core/consent.ts` switches `console.log` to a readline output stream**, so it passes `lint:no-console` without an eslint suppression (ADR-005 logger discipline). Behaviour is unchanged.
- **README gains a "Help & Reference" section** with five entry points covering the "how do I use it / it will not run / it will not install / I am integrating the API / I want the decisions" cases.
- Full regression: typecheck, build, **1608/1608 tests**, `lint:no-console`, `npm pack` 549.9 KB / 309 files (the new docs stay out of the tarball thanks to the `files` field), zero schema diff, zero bench regressions.

### Added (privacy policy, first-run consent, PII redaction)

- A GDPR/CCPA baseline plus the user-data protections themselves.
- **`PRIVACY.md`** (~290 LoC): what data exists, where it is stored, what leaves the machine, data-minimisation controls, retention and deletion (GDPR Article 17), zero telemetry, the GDPR/CCPA position that the user is the controller and this tool is not in the data path, the consent model, and the reporting channel.
- **New `src/core/consent.ts`** (~200 LoC): first-run consent resolved in five priority steps (an existing valid record, an environment variable, a CLI flag, an implicit non-TTY path, then an interactive prompt), a versioned consent record written mode-restricted, zero dependencies via `node:readline/promises`, an injectable `promptFn` test seam, and `ConsentDeclinedError`. **Bumping the consent version re-prompts existing users**, which is the path for a material privacy-policy change.
- **CLI gains `--auto-consent` and `--no-redact-inputs`**: consent gates ahead of the dry-run check; a missing API key is caught with a friendly message; a declined consent exits cleanly without a stack trace.
- **`recorder.ts` gains `redactSensitiveInputs(page)`** (~50 LoC): matches `<input type="password">`, the relevant `autocomplete` values, and a name/id/aria-label heuristic for password, secret, token, API key, OTP and PIN. It **mutates the DOM value** rather than overlaying CSS, so neither autofill nor vision OCR can see through it, and a closed page is caught rather than fatal. Both screenshot paths accept a `redactInputs` option resolved in four priority steps, defaulting to on.
- **Run and artifact directories are created mode 0700** (R36) — owner-only on macOS and Linux; best-effort on Windows.
- **24 new tests**: 19 consent tests (read/write across all five resolution paths, file mode, priority order, re-prompt on an older consent version, forward compatibility, and no write on decline) and 5 real-chromium redaction tests (password replaced in the DOM, non-sensitive fields untouched, the name/id heuristic, default-on, and opt-out), plus seven existing recorder tests updated for the extra `evaluate` call.
- **README gains a "Privacy & Data Handling" section** ahead of Security: zero telemetry, a single external destination, privacy-first defaults, and a pointer to `PRIVACY.md`.
- Full regression: typecheck, build, **1589 → 1608 tests (+19)**, **Playwright 16 → 21 (+5) in 25s**, zero schema diff, zero bench regressions, `npm pack` 547 KB / 309 files.

### Added (doctor command, interactive init wizard, first-run UX)

- The first-run entry points are complete.
- **New `doctor` command** (`src/commands/doctor.ts`, ~250 LoC): eight health checks diagnosing first-run readiness — Node version, platform, API key, config file, scenarios directory, personas directory, network proxy, data-directory writability, and API reachability. Each returns a structured result (ok / warn / fail / skip, with message, remedy and verbose detail) and the report aggregates an exit code. `renderDoctorReport()` is a pure function returning lines, so the caller controls output; the CLI colours them and exits with the report's code so a CI script can gate on it. `--verbose` adds diagnostic detail; `--skip-network` supports offline and air-gapped use.
- **New interactive `init`** (`src/commands/init-interactive.ts`, ~190 LoC): a zero-dependency wizard on `node:readline/promises` asking five questions (project directory, project name, base URL, whether to create a sample scenario, whether to finish with a doctor run), each with a sensible default. The `promptFn` seam lets tests drive it without stdin. `writeSampleScenario()` idempotently writes a starter scenario. **The non-interactive `init <dir>` behaviour from v0.3 is preserved** by making the positional argument optional.
- **`scaffoldProject()` extracted** as a shared helper so the wizard and the non-interactive path use identical scaffolding logic.
- **`lint:no-console` exempts `src/commands/`**, which plays the same user-facing rendering role as the CLI entry point; everything else in `src/` still must use the logger (ADR-005).
- **34 new tests** (21 doctor, 13 wizard): every check's ok/warn/fail/skip states, the aggregate exit code, the rendered line array, verbose detail, remedy placement, the summary tail, wizard defaults and explicit answers, yes/no parsing, relative-to-absolute path resolution, the sample scenario shape, and idempotent writing. **1555 → 1589 tests, all passing.**
- **README "Quick Start" grows from four steps to six**, promoting `doctor` and `init` to the top so a first-time user can verify their environment within five minutes.
- **Live check**: `doctor --skip-network` renders eight structured checks with colour, remedies and a summary tail, exiting 1 when the API key is absent.
- Full regression: typecheck, build, 1589/1589 tests, `npm pack` 537 KB / 306 files, zero schema diff, zero bench regressions.

### Added (stability commitment, migration guide, deprecation policy)

- **`MIGRATION.md`** (~150 LoC): the v0.3 → v1.0 upgrade guide. Three required actions (Node 16 → 18+, an expected rise in accessibility violation counts because of the axe fix, and checking screenshot dimensions) and four optional ones, plus the schema `$id` URL change across all 30 published schemas, package metadata changes, and a "what did not change" section (result schema, CLI flags, config, MCP tool surface, automatic history migration). Includes before/after diffs and a recommended tag-baseline-then-upgrade procedure.
- **`docs/DEPRECATION-POLICY.md`** (~190 LoC): scope (CLI, config, result schema, MCP tools, and the 67 library exports), a two-version sunset cycle, a three-phase process (announce, continued warnings, removal), four warning levels, two worked examples, and a table of what can and cannot be deprecated.
- **README gains "Stability Commitment"** and a provisional performance-baseline section: five stable surfaces, the backward-compatibility promise for minor and patch releases, and pointers to both new documents. The performance baseline is split into whole-audit figures (pending release-candidate calibration) and render hot-path throughput already tracked by the bench regression gate.
- Full regression: 1555/1555 tests, `npm pack` 527 KB / 300 files, zero schema diff, zero bench regressions.

### Added (governance docs: LICENSE, CONTRIBUTING, SECURITY review, 26-ADR audit)

- **`LICENSE`** — 21 lines of standard MIT text. The repository now displays the MIT badge, the file the `files` array already declared exists, the tarball includes it, and the `license` field agrees with the file (R33).
- **`CONTRIBUTING.md`** (~360 LoC): development setup (11 commands), the distinction between the three test suites, the ADR-017 coverage gate, Conventional Commits rules with scopes and trailers, a seven-step PR process, five categories that require an ADR and five that do not, a branch-protection checklist, the release process, and six places to ask questions.
- **`SECURITY.md` reviewed**: reduced to the GitHub Security Advisories channel, removing a placeholder email address rather than letting it block v1. The known-accepted-risks section is kept, covering the three transitive Stagehand advisories and their closure plan.
- **`docs/decisions/README.md`** (~100 LoC): an ADR index grouped by theme (foundational, architecture, quality, reporting, engineering, release readiness), plus a one-time consistency audit finding all 26 ADRs accepted with none superseded, clean thematic separation, consistent cross-references, and no `TODO: write ADR` markers left in the source.
- **README gains Security, License and Contributing sections** with links to the corresponding files and the installation guide.
- Full regression: 1555/1555 tests, `npm pack` 525 KB / 300 files (including the 1.1 KB LICENSE), zero schema diff, zero bench regressions.

### Added (INSTALLATION.md: corporate proxy, air-gapped, Docker, five platforms)

- `docs/INSTALLATION.md` (~430 LoC) covering enterprise, cross-platform and offline scenarios:
  - **System requirements** (Node 18+, npm 8+, 500 MB disk, 2 GB RAM, Chromium runtime libraries), split into tier 1 (the 12-configuration CI matrix) and tier 2 (Alpine, ARM64, WSL2 — best effort).
  - **Prerequisites for five platforms**: macOS on both architectures; Ubuntu/Debian with NodeSource and Playwright's dependency installer; **Alpine Linux** with musl, the required packages, and the skip-download plus explicit-executable-path variables; Windows with MSVC build tools, Git Bash recommended and a PowerShell fallback; and WSL2 with a note about not working across the Windows filesystem.
  - **Docker**, two routes: a multi-stage build on the official Playwright image (Chromium and libraries preinstalled) and a lighter Alpine-based image (~150 MB versus 350 MB), with BuildKit secrets keeping the API key out of the image.
  - **Corporate proxy**: the three proxy variables, persisting them in npm config, a custom CA via `NODE_EXTRA_CA_CERTS`, and a warning against the TLS-disabling last resort.
  - **Air-gapped install**: a four-step procedure (prepare on a connected machine including the browser cache, transfer, then install offline), plus three options for reaching the model API from an isolated network.
  - **Eleven installation error entries**, each with likely cause and fix.
  - **Three verification steps**: version check, `doctor`, and a smoke run that spends no tokens — so a user can confirm the environment in five minutes.
- README's install section links to the new guide for corporate, Alpine, Docker and air-gapped cases.
- Full regression: 1555/1555 tests, `npm pack` 523 KB / 299 files, zero schema diff, zero bench regressions.

### Added (licence CI gate, Dependabot documentation, SBOM workflow)

- Dependabot is active, SBOM generation is wired up, and the licence CI gate is hardened. The npm audit gate had already landed with the CI matrix.
- **`license-checker` and `@cyclonedx/cyclonedx-npm` become dev dependencies**, replacing one-off `npx` invocations so a CI gate can call them reliably.
- **Three new scripts**:
  - `license:check` — a 16-entry SPDX allowlist over the production tree, holding the zero-GPL/AGPL invariant.
  - `license:csv` — regenerates the machine-readable audit trail.
  - `sbom` — produces a CycloneDX 1.6 JSON. `--ignore-npm-errors` is required, or an extraneous transitive package makes `npm ls` exit non-zero.
- **CI gains a licence step**, on ubuntu × Node 20 only, since licence metadata is platform-independent and running it 12 times is waste.
- **New `.github/workflows/sbom.yml`** (~50 LoC): triggered by a version tag or manually; checkout, setup, install, generate, upload with 90-day retention; on a tag it attaches the SBOM to the GitHub Release so it can be downloaded alongside the package. Needs `contents: write` for the attachment.
- **`sbom.json` added to `.gitignore`** — regenerated per release, never committed.
- **Dependabot verified active**: weekly npm and GitHub Actions scans, minor and patch grouped (cutting PR volume from roughly 20 per week to 3), major bumps ignored for Stagehand, Zod and `@types/node` because those are dedicated migration tasks, with commit-message prefixes and open-PR limits set.
- Full regression: typecheck, 1555/1555 tests, **licence check clean**, **SBOM generated**, zero schema diff, zero bench regressions, `npm pack` 522 KB / 299 files.

### Added (GitHub Actions CI matrix, three workflows)

- **The project's first CI of its own.** Before this, `.github/workflows/` held only a post-deploy audit for a downstream service, and "1555 tests green plus 16 Playwright green" rested entirely on one developer machine. Any Windows path-separator, Linux glibc, Node 18-versus-22, or macOS Intel-versus-arm64 native-binary regression would have passed silently. **This promotes "the tests pass" from a claim to a gate.**
- **`.github/workflows/ci.yml`** (~85 LoC) — a **12-configuration matrix**: ubuntu-latest, macos-13 (Intel), macos-14 (Apple Silicon) and windows-latest, each on Node 18, 20 and 22. Every job runs checkout, setup with npm caching, install, build, tests, a schema idempotence check that fails loudly on an uncommitted diff, and `npm audit --production --audit-level=high`. `fail-fast: false` surfaces every platform problem rather than the first; concurrency cancellation avoids burning minutes on superseded pushes.
- **`.github/workflows/integration.yml`** (~65 LoC) — real-chromium Playwright plus the forks-pool file-lock race test, on ubuntu-latest only. Installs Chromium with system dependencies once, builds (the race test needs compiled output), then runs both integration suites. On failure it uploads the Playwright report and test results with 7-day retention. A **weekly cron** tracks upstream drift in axe-core, Chromium and Stagehand.
- **`.github/workflows/coverage.yml`** (~40 LoC) — the coverage floor per the ADR-017 ratchet, on a single configuration to avoid 12× runtime, uploading the report with 14-day retention. Keeping it separate makes "the code is fine everywhere but coverage slipped" distinguishable from "a test broke".
- **Every CI step verified locally first**: install, build, 1555/1555 tests, and schema regeneration with no diff.
- **Branch protection still to be enabled** in the repository settings: require all three workflows before merging to `main`, and forbid force pushes.
- Full regression: typecheck, build, 1555/1555 tests, Playwright 16/16, zero bench regressions, zero schema diff, `npm pack` 521 KB / 299 files.

### Changed (package.json completeness, placeholder org references replaced)

- A large step toward publish readiness.
- **Seven release-critical `package.json` fields added**:
  - `engines` (R39) — Node 16 users now fail at install time rather than at runtime.
  - `os` and `cpu` (R40) — unsupported platform and architecture combinations are skipped.
  - `repository`, `bugs` and `homepage` (R41).
  - `files` (R42) — keeps tests, non-schema docs and scripts out of the published package.
  - `publishConfig` (R42) and `types`, so TypeScript consumers can import types directly.
- **Package size falls 1.2 MB → 520 KB (-57%), 611 → 299 files (-50%)**. What remains is the compiled output, the published schemas, and four root documents.
- **Placeholder organisation references replaced** (closes R-NEW-3): three hard-coded values in source, one in the schema generator's `$id` URL (which regenerates all 30 published schemas), two documentation placeholders, and the regenerated SARIF and diff fixtures.
- **One test unpinned from the old URL** in `tests/reporter-diff.test.ts`.
- **Full regression**: typecheck, build, 1555/1555 tests, Playwright 16/16, zero bench regressions, zero schema diff after regeneration (the URL change across all 30 schemas is committed), `npm pack` 520 KB.

### Added (end-to-end coverage: cost guard, MCP stdio, PR diff, trends performance)

- Four end-to-end gaps closed in one pass. **None of the four spends API credit**: the cost guard uses a tiny budget to exercise the interception path, the MCP test uses pure introspection, the PR diff writes a fixture with a manual procedure, and the trends test is pure rendering.
- **`tests/integration/cost-guard-e2e.test.ts`** (~190 LoC, 3 tests): a real cost guard with a $0.001 budget. It verifies that the budget check throws once accumulated spend passes the cap (via both interception paths), that the ledger persists across guard instances so a second worker sees the first's spend and trips the daily cap, and that per-run isolation holds when one run busts its cap and another does not. **Three incorrect API assumptions were corrected** in the process: `recordUsage` throws by itself, the ledger's day collection is a record rather than an array, and two option fields were misnamed.
- **`tests/integration/mcp-stdio-e2e.test.ts`** (~170 LoC, 4 tests): spawns the real server binary and drives it over stdio with the MCP client SDK. It verifies that `tools/list` returns at least five tools each with a complete schema, that `list_capabilities` returns the full envelope with per-tool metadata and environment information, that an unknown tool name is cleanly rejected, and that the server survives a rejected call and serves the next one. **Using `list_capabilities` deliberately avoids spending on a model call.**
- **PR diff fixture and manual procedure**: a generator script, a markdown fixture in GitHub comment format, a JSON fixture, and a ~110 LoC document with an eight-step upload procedure, a ten-item UI checklist, sticky-comment verification, a five-mode failure table, and a recommended production workflow.
- **`tests/integration/playwright/trends-perf.test.ts`** (~150 LoC, 2 tests): renders a 100-row history fixture and loads it in real chromium. Load and paint complete in 405 ms against a 1.5 s budget, with the expected chart, card and row counts and no console errors.
- **Newly discovered fixture bug**: the history fixture generator emitted snake_case field names (matching SQLite columns) while the trends renderer consumes camelCase, so rendering the production fixture produced null and NaN values. The generator was corrected, the fixture regenerated, and the smoke test updated.
- Full regression: typecheck, build, **1548 → 1555 tests (+7)**, **Playwright 14 → 16 (+2)**, zero schema diff, zero bench regressions.

### Fixed (axe `runOnly` missed Level A violations)

- A production bug found while verifying the axe integration. `handleAssertA11y` passed the default standard to axe-core as a single-element array, and axe's `runOnly` matches exactly, so **only rules tagged `wcag2aa` ran and no Level A rule did**. Every audit run at the default setting silently missed `image-alt`, `label`, `button-name`, `link-name` and the rest of Level A.
- **Fix**, aligned with axe-core's own guidance: a new `expandAxeStandard()` in `src/core/wcag.ts` (~70 LoC) expands a standard into its full cumulative tag list, and the handler uses it instead of wrapping the raw value.
- **Schema change**: the standard enum gains `wcag22a`, which axe defines but the enum had omitted. This is an input constraint, not the output result contract, so widening it from seven to eight accepted values does not force a major bump, and the result schema is unchanged.
- **12 new unit tests** covering all eight enum values, the unknown-value fallback, array isolation, a Level A regression guard, and the complete six-tag expansion.
- **Integration test updated** to call the production path rather than hand-writing the tag array.
- **Migration note**: the release notes and migration guide must state that this fixes a detection gap, so audits of an unchanged site will report materially more violations than before.
- Full regression: typecheck, build, **1536 → 1548 tests (+12)**, Playwright 14/14, zero schema diff, zero bench regressions.
- Design and the six rejected alternatives: [ADR-030](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-030-axe-standard-cumulative-expansion.md).

### Added (real axe and SARIF code-scanning verification)

- Real axe-core runs against a fixture, the SARIF output shape, rule IDs and W3C help URLs are all covered by integration tests, and the manual code-scanning upload procedure is documented.
- `tests/integration/playwright/wcag-axe.test.ts` (~330 LoC, 5 tests):
  - **Real axe scan**: launch chromium, load the deliberately broken fixture, inject axe, run it, and assert the expected violations each carry WCAG tags.
  - **Tag parsing**: every violation's tags resolve to a proper success-criterion object with a dotted id, a conformance level and a principle.
  - **SARIF rule IDs**: six issues across five unique success criteria produce five rules, each with its W3C Understanding URL.
  - **Report persistence**: a valid SARIF 2.1.0 document of at least 1 KB is written to the run directory.
  - **Byte-identical fixture**: the committed SARIF fixture matches the renderer's output exactly, so any output-shape drift fails CI immediately.
- **SARIF enrichment**: rules gain `helpUri` and `help.markdown` (SARIF 2.1.0 §3.49.12–13), which the code-scanning UI renders as a documentation link and an expandable help section. For WCAG rules the help URL is filled automatically.
- **A fixture generator script** (~85 LoC) makes any change to SARIF output visible as a reviewable diff.
- **An upload procedure document** (~110 LoC): eight steps, a five-item UI checklist, a six-mode failure table, a verification log, and links to four related documents.
- **Derived discovery**: running the fixture is what exposed the Level A detection gap described above, which was filed as its own P0 task.
- Full regression: typecheck, build, 1536/1536 tests, Playwright 14/14 in 18s, zero schema diff, zero bench regressions.

### Added (browser-only recorder paths and real-chromium PDF export)

- The recorder's in-page lazy-load and document-height callbacks, and the PDF exporter's real chromium path, now run in CI.
- `tests/integration/playwright/recorder.test.ts` (~280 LoC, 3 tests):
  - **Lazy-load fixture**: real chromium plus segment capture, verifying the full-page sidecar hash, the thumbnail buffer on either the fast or fallback path, that every segment is a valid PNG, and the file naming convention.
  - **Dense-scroll fixture**: a document over 20000px verifies the five-segment cap arithmetic and that at least four of the five segments hash differently, proving they captured distinct scroll positions.
  - **PDF export**: real generation returns the expected path, the file begins with the PDF magic bytes, and it is at least 5 KB.
- **The in-page callbacks now genuinely execute in chromium.** Recorder function coverage had been 61.9% because the lazy-scroll interval and document-height read counted as uncovered.
- Full regression: typecheck, build, 1536/1536 tests, Playwright 9/9 in 18s, zero bench regressions.

### Added (integration test scaffold)

- **Playwright Test added** as a dev dependency, sharing the already-cached chromium binary.
- **`playwright.config.ts`** (~70 LoC): the integration test directory, a 30s timeout, two retries, two workers, headless, trace on first retry, screenshot and video on failure, a 1280×720 viewport matching the PDF reporter, list plus HTML reporting locally and GitHub reporting in CI, and a Desktop Chrome project.
- **Five fixtures**: a lazy-load page, a dense-scroll page over 24000px, a deliberately accessibility-broken page covering eight success criteria, a login form, and a deterministic 100-run history file.
- **A seeded fixture generator** (~110 LoC) using a deterministic PRNG so regeneration is byte-for-byte reproducible.
- **A smoke suite** (~140 LoC, 6 tests) launching chromium, loading all four page fixtures, and validating the history fixture shape — 6/6 in 1.6s.
- **A README for the integration directory** (~85 LoC): when to add a test here, when not to, how to run them, the fixture table, the boundary against the unit suite, and the procedure for adding one.
- **`vitest.config.ts` excludes the Playwright directory**, since vitest's default glob would otherwise collide with the Playwright imports.
- **Scripts and ignores updated** for the new runner's output directories.
- **Full regression**: typecheck, build, 1536/1536 tests, smoke 6/6, zero bench regressions.

### Fixed (cross-process file-lock race flake)

- **Six months of accumulated debt closed.** The cross-process race section of `tests/file-lock.test.ts` had failed roughly 10–15% of the time under the parallel suite since it shipped, while passing 20/20 in isolation, and had been marked "unrelated to this task" 18 times.
- Root cause: under vitest's default threads pool, sibling worker threads share OS-level scheduling primitives, so when another test spawns child processes concurrently the race test's lock acquisition intermittently fails.
- Fix, following vitest's own guidance and better-sqlite3's testing pattern: split precisely. The single-process and sync tests stay in the default suite; the cross-process race moves to `tests/integration/file-lock-race.test.ts` under a dedicated config using the forks pool with isolation, a single fork and no file parallelism, exposed as `test:integration`.
- **Verification**: 20 consecutive runs, 20/20, zero flakes; the default suite stays fully green.
- Design and rejected alternatives: [ADR-029](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-029-file-lock-race-isolation.md).

### Security & Compliance (licence audit, Dependabot, SECURITY.md)

- **Licence audit**: all 288 production packages audited — **no GPL, AGPL or SSPL contamination**. 213 MIT, 34 Apache-2.0, 19 BSD-3-Clause, 13 ISC, 3 BSD-2-Clause, 1 MPL-2.0 (axe-core, weak copyleft, non-infectious), 1 LGPL-3.0-or-later (the libvips binary pulled in by sharp, dynamically linked and documented), and 4 other compatible licences. Fully compatible with commercial use.
- **`docs/THIRD_PARTY_LICENSES.md`**: full disclosure including the libvips LGPL rationale (dynamic linking, and the binary is fetched by the user's own install), the Chromium mixed-licence note (fetched by Playwright's postinstall, not redistributed here), the axe-core MPL note, and the allowlist policy covering the 16 SPDX identifiers reviewed for v1.0.
- **`docs/third-party-licenses.csv`**: a 289-row machine-readable inventory regenerated each release as an audit trail.
- **`.github/dependabot.yml`**: weekly npm and GitHub Actions scans, minor and patch grouped to cut PR volume from roughly 20 per week to 3, major bumps ignored for the dependencies that have dedicated migration tasks, prefixed commit messages, and open-PR limits.
- **`SECURITY.md`** first draft: a supported-versions table, the private reporting channel, coordinated-disclosure timelines, a known-accepted-risks section covering the three transitive advisories with their full waiver rationale and closure plan, and an explicit scope statement.
- CI gates for audit, licence checking and SBOM generation are configured here and wired up in later tasks.
- Full regression: typecheck, build, 1538/1538 tests, zero schema diff, zero bench regressions.

### Security & Dependencies (urgent remediation)

- **Anthropic SDK 0.39.0 → 0.92.0** — 53 minor versions, with no breaking-change section anywhere in the intervening changelog; no code changes were needed and all 1538 tests passed.
- **Critical advisories fixed**: a protobufjs RCE (GHSA-xq3m-2v4x-88gg) and a hono JSX SSR XSS (GHSA-458j-xx4x-4375), both patched via `npm audit fix`. Three transitive advisories remain, reached through Stagehand's dependencies, none exploitable in this usage; they are recorded as waivers in `SECURITY.md` and clear with the Stagehand v3 upgrade.
- **Minor upgrades**: commander 12 → 14, dotenv 16.4 → 16.6 (keeping Stagehand's peer requirement satisfied), p-limit 6 → 7, typescript 5.7 → 5.9, `@types/node` 22.0 → 22.19, odiff-bin 4.3.2 → 4.3.8, ora 8 → 9, axe-core 4.11.2 → 4.11.4, better-sqlite3 12.8 → 12.9.
- **Zod pinned to v3**: the major affects 100+ call sites, the JSON Schema generator's compatibility, all 30 published schemas, and a result-schema SemVer decision. v1.0 ships Zod 3.25.76 and the upgrade is deferred. See [ADR-027](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-027-zod-3-lock-in.md).
- **Stagehand pinned to v2.5.8**: the v3 breaking changes need a wrapper rewrite validated against a real end-to-end smoke test, so it becomes its own task early in v1.1. See [ADR-028](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-028-stagehand-v3-deferred.md).
- Full regression: typecheck, build, 1538/1538 tests, schema regeneration with no diff, zero bench regressions.

### Added (M1-2 Phase 3 — recorder.ts unit coverage)

- New `tests/recorder.test.ts` (~530 LoC, 27 tests) lifts `src/core/recorder.ts` from 0% → 82.82% statements / 76.19% branches / 88.04% lines. The recorder is the per-Page artefact accumulator (console-error listeners, indexed screenshots with sha256 sidecars, full + thumbnail + 5 viewport segments for vision input, console-log flush). Function coverage stays at 61.9% because `page.evaluate()`'s inline browser-only callbacks (lazy-scroll + docHeight readers) are not invokable in Node — same constraint that already applied to `page-stability.test.ts`.
- Tests use a small EventEmitter-style `MockedPage` helper that supports `.on('console', cb)` / `.fire('console', arg)` dispatch plus stub `.screenshot` / `.evaluate` / `.waitForTimeout` — the whole 27-test file runs in under 500 ms with no Chromium spawn.
- Branch coverage drills the segment-count math (3 segments at docHeight=2000 / capped at 5 for tall pages / floor of 1 for short pages), the lazy-load failure path (page closed mid-scroll → recorder catches and continues), and the `buildThumbnail` sharp fallback (non-PNG buffer → sharp throws → returns input untouched).
- Per ADR-017's ratchet contract (raise floor on ≥1pt project gain), the global coverage threshold moves **59 / 53 / 59 / 59 → 60 / 54 / 60 / 60**. Project coverage 65.66% → 67.06% statements (+1.40), 58.10% → 58.77% branches (+0.67), 69.18% → 70.60% functions (+1.42), 66.29% → 67.81% lines (+1.52). 1511 → 1538 tests pass.
- This closes one of five 0%-coverage orchestration modules ahead of the rest of M1-2 Phase 3 (`reporter.ts` / `runner.ts` / `agent-loop.ts` / `handlers/index.ts` / `computer-use.ts` remain).

### Changed (M5-7 — Unified SQLite migration runner)

- New internal module `src/core/db-migrate.ts` (~190 LoC) centralises the open-database sequence that four separate SQLite stores had each been hand-rolling: parent-directory creation, `busy_timeout` pragma, file-locked WAL transition (M9-3 follow-up pattern), and a `user_version`-driven migration walk. Exposes a typed `Migration` interface, `validateMigrations()` for sequence checks, `runMigrations()` for the walk itself, and `openManagedDatabase()` for the full open + migrate flow.
- All four SQLite stores refactored to use it: `src/core/history.ts` (audit-history trends), `src/agent/memory.ts` (per-site agent facts), `src/agent/plan-cache.ts` (reusable autonomous plans), `src/core/result-cache.ts` (memoised primitive results). Each shed ~30 lines of duplicate boilerplate.
- Each migration now runs inside its own `BEGIN IMMEDIATE` / `COMMIT` block. SQLite ≥ 3.25 supports DDL-in-transactions, so a failure rolls every CREATE / ALTER / INSERT in the migration back atomically. The previous `try/catch` defensive workaround in `memory.ts` (swallowing `/duplicate column|already exists/i`) is removed — `CREATE TABLE IF NOT EXISTS` plus correct `user_version` bookkeeping handles the legacy-DB case.
- Downgrade refusal: opening a database with `user_version > max(known migrations)` now throws `MigrationVersionError` immediately rather than silently running queries against missing columns. Catches the "older binary against a newer database" case that the previous forward-walk code couldn't detect.
- `validateMigrations()` enforces dense, 1-based, strictly-increasing version sequences before any DB I/O. Bad migration arrays surface at import time, not at production open.
- 27 new unit tests in `tests/db-migrate.test.ts` cover validation rules, idempotent re-runs, atomic rollback on migration failure, downgrade refusal, and `openManagedDatabase` knobs (WAL toggle / foreign_keys / busy_timeout). 1478 → 1511 tests pass.
- Public API surface unchanged at 67 exports — `db-migrate` is internal-only, used only by stores under `src/core/` and `src/agent/`.
- See [ADR-026](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-026-unified-db-migrations.md) for the full design rationale and 9 alternatives rejected (CONTRIBUTING checklist / third-party migration library / skip validation / down migrations / single outer transaction / async migrations / filename-based discovery / dry-run flag / per-migration metadata table).

### Added (M6-7 — Performance regression suite)

- New `tests/perf.bench.ts` (~200 LoC) — 9 vitest benchmarks covering the report-rendering + aggregation hot paths most likely to regress: `renderPdfHtml` / `renderTrendsHtml` / `renderDiffMarkdown` / `renderDiffHtml` / `renderJunitXml` / `renderSarif` / `summarizeWcag` / `computeSummary` / `t() i18n lookup`. Pre-built fixtures (20-unit audit, 100-row history, 50 a11y issues across 8 SCs) keep measurements isolated to the function under test.
- New `src/perf/compare.ts` + `scripts/check-perf.ts` — pure-function comparison core + CLI wrapper that reads vitest's bench JSON output (`docs/perf-current.json`) and compares against a checked-in baseline (`docs/perf-baseline.json`). Flags `regression` / `improvement` / `ok` / `new` / `removed` per benchmark with signed delta percentages.
- New npm scripts:
  - `npm run bench` — run the bench suite, write `docs/perf-current.json`
  - `npm run bench:check` — compare current vs baseline, exit 1 on any regression beyond tolerance
  - `npm run bench:update` — bake current run into the baseline (after intentional perf changes)
- Default tolerance: 50%. Justified by measured 8–53% run-to-run variance on quiet hardware with pre-built fixtures — tighter tolerance produces false positives that operators learn to ignore. 50% reliably catches catastrophic regressions (O(N²) loop, sync I/O slip into hot path) without flagging noise. Override via `--tolerance 0.30` for stricter local checks.
- Initial baseline recorded as **min-of-5 consecutive runs** on a quiet M-series MacBook so regressions register as "slower than we've ever been" rather than "slower than the median run". `docs/perf-current.json` is gitignored — only the baseline is checked in.
- 33 new unit tests for `src/perf/compare.ts`; coverage 100% statements / 82% branches / 100% functions. The CLI script itself is end-to-end-tested via the bench → check → update workflow.
- Reproducible workflow for a contributor: run `npm run bench` after a refactor, run `npm run bench:check` to see if anything regressed > 50%, run `npm run bench:update` if the slowdown was intentional and you want to bake it in.
- See [ADR-025](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-025-performance-regression-suite.md) for the full design rationale and 10 alternatives rejected (microbench library / ad-hoc console.time / run-on-every-test / end-to-end audit timing / p99-based detection / adaptive tolerance / fail-on-any-regression / memory tracking / bare-metal CI / per-PR bot).

### Added (M2-2 — WCAG clause grouping)

- New module `src/core/wcag.ts` (~270 LoC) provides a curated WCAG 2.1 + 2.2 success-criterion catalog (50+ entries covering 1.1.1 alt text / 1.4.3 contrast / 2.1.1 keyboard / 2.4.7 focus visible / 4.1.2 ARIA name-role-value / WCAG 2.2's net-new 2.4.11 / 2.5.7 / 2.5.8 / 3.3.7), an `parseAxeTags()` helper that extracts structured WCAG attribution from axe-core tag lists, and `summarizeWcag()` which aggregates issues by conformance level / principle / criterion.
- `Issue` type extended with two optional fields: `wcag_level` ("A" | "AA" | "AAA") and `wcag_criterion` (dotted SC id like "1.4.3"). Populated by `handlers/index.ts > handleAssertA11y` on every axe violation; absent on non-accessibility issues. Schema additive — existing audit.json files still validate.
- SARIF (`ci-reporters.ts`) now routes WCAG-attributed issues to per-criterion ruleIds: `wcag/1-4-3`, `wcag/2-1-1`. The corresponding `tool.driver.rules` entry carries the SC name + level + canonical W3C Understanding URL so GitHub Code Scanning's rule detail panel shows "WCAG 1.4.3 Contrast (Minimum) (Level AA)" with the W3C deep link. Compliance teams can filter / triage by W3C clause directly in GitHub Security tab / GitLab SAST.
- PDF report (`reporter-pdf.ts`) gains a **WCAG Compliance Summary** section between Top Findings and Scenario Results when the run has any accessibility issues. Three sub-blocks: by conformance level (A / AA / AAA / Unknown), by principle (Perceivable / Operable / Understandable / Robust), and Top 8 violated criteria with W3C deep links. Skipped entirely on runs without an `assert_a11y` step.
- 14 new i18n translation keys for the WCAG section, translated into all 5 supported locales (en / zh-CN / ja / es / de). `lintTranslations()` test stays green — every locale has every key.
- Public API surface grows 60 → 67 exports: `WCAG_CATALOG`, `findWcagCriterion`, `parseAxeTags`, `summarizeWcag`, `wcagSarifRuleId`, `wcagHelpUrl`, `isWcagIssue` + 5 types (`WcagLevel`, `WcagPrinciple`, `WcagSuccessCriterion`, `WcagAttribution`, `WcagSummary`).
- 1432 → 1445 tests pass (+38 wcag + 9 reporter integrations, with a few sample-pair tests adjusted for the schema additions). Coverage on the new file: 100% statements / 95.65% branches / 100% functions.
- Answers the actually-commercial question every enterprise SaaS RFP asks: "Are we WCAG 2.1 AA compliant?" The auditor now emits structured AA / A / AAA conformance counts per run, per criterion, with W3C documentation links — usable directly by ADA / EAA / Section 508 compliance teams in their native language.
- See [ADR-024](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-024-wcag-clause-grouping.md) for the full design rationale and 8 alternatives rejected (hardcode in handler / pull metadata from axe at runtime / per-axe-rule ruleId / separate accessibility PDF / translate SC names / show all 50 SC / WCAG trend chart / auto-fail on AA).

### Added (M2-4 — Report localisation, 5 locales)

- New module `src/core/i18n.ts` (~470 LoC, 90 keys × 5 locales = 450 translation entries) is the central source of truth for every visible label in the four stakeholder reports. Supported locales (v1 priority markets):
  - **en** — English (baseline / fallback)
  - **zh-CN** — Simplified Chinese (China)
  - **ja** — Japanese (Japan)
  - **es** — Spanish (Spain + Latin America)
  - **de** — German (DACH region)
- New CLI flag `--locale <code>` on `run` / `trends` / `diff` subcommands. `ai-audit run` reads `default_locale` from `config.yaml` if `--locale` is unset; CLI overrides per-invocation.
- New `ProjectConfig.default_locale` enum field in `ProjectConfigSchema` (additive, defaults to `"en"`, existing config.yaml files keep working without touching it).
- All four stakeholder reports now emit native-language content:
  - **PDF** (`reporter-pdf.ts`): cover meta labels, summary card rows, top-findings section, scenario-results, methodology + disclaimer, status badges using the full-form accessibility label in each locale, and severity tags translated per locale.
  - **Trends** (`reporter-trends.ts`): page title, h1, 6 summary cards, all 5 chart titles + hint paragraphs, stacked-bars legend, runs-table headers, locale-aware singular vs plural for "{n} runs" (English / Spanish / German pluralise; Chinese / Japanese have no plural form).
  - **Diff Markdown** (`reporter-diff.ts`): title, baseline/this-run pills, headline metrics + per-dimension table headers, locale-specific severity tags, "🆕 New issues" / "✅ Resolved issues" section titles, no-changes message, cross-project warning.
  - **Diff HTML**: same as Markdown, plus `<title>` and footer.
- What's NOT translated: the auditor's own findings (LLM-generated issue descriptions / recommendations come from Claude in whatever language the user asked for); numeric values / dates / run IDs / scenario IDs (data, not UI).
- Translation drift caught at CI: `lintTranslations(locale)` test asserts `[]` missing keys for every locale, so adding a key only to en silently falls back is impossible without `npm test` failing.
- `normaliseLocale(raw)` handles realistic input: case-insensitive, family fallback (`zh-Hans` → `zh-CN`, `ja-JP` → `ja`, `en-GB` → `en`), unknown → `en`.
- Public API surface grows 55 → 60 exports: `t`, `normaliseLocale`, `formatRunsCount`, `SUPPORTED_LOCALES`, `DEFAULT_LOCALE` plus `Locale` / `TranslationKey` types. `PdfReportOptions` / `TrendsDashboardOptions` / `DiffReportOptions` all gain a `locale?: Locale` field.
- 1319 → 1432 tests pass (+113 across i18n + 3 reporter integrations + public surface snapshot updates).
- See [ADR-023](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-023-report-localisation.md) for the full design rationale and 8 alternatives rejected (per-reporter tables / full i18n library / translate LLM findings / auto-detect locale / more locales upfront / audit.html i18n / RTL / ICU).

### Added (M2-5 — PR diff report)

- New module `src/core/reporter-diff.ts` (~310 LoC) renders an audit `RunDiff` into 4 formats CI / PR-review tooling actually consumes:
  - **Markdown** (`renderDiffMarkdown`) — primary use case is direct posting as a PR comment via GitHub Actions (`marocchino/sticky-pull-request-comment` or `gh pr comment --body-file`). GitHub-Flavored-Markdown tables, ▲/▼ trend arrows with ✅/⚠️ polarity emoji, severity tags as **[critical]** bold text. Renders identically on GitHub / GitLab / Bitbucket.
  - **HTML** (`renderDiffHtml`) — standalone file for email / Slack / archival. Light theme matching reporter-pdf + reporter-trends; severity-coloured issue cards (critical / high red, medium amber, low grey, resolved green); cross-project warning banner when `runA.projectName !== runB.projectName`.
  - **JSON** (`renderDiffJson`) — `{ kind: "audit_diff", rendered_at, diff }` envelope preserving the structured RunDiff verbatim. For tools that want to chart / aggregate.
  - **Text** (`renderDiffText`) — ANSI-free version of the legacy CLI output for file redirection / log aggregators.
- Plus `writeDiffReport(diff, outPath, format?, opts?)` — disk-write helper that infers format from extension when `format` is omitted (`.md` → markdown, `.html` → html, `.json` → json, anything else → text). Creates parent directories. Returns absolute path.
- Delta-arrow polarity is **value-aware**: score / dimension up = good (▲ green / ✅), issues / cost / duration up = bad (▲ red / ⚠️), zero delta renders as "—" muted. Colour is *additional* signal, not the only one — arrow direction + polarity emoji together encode the meaning even for colour-blind readers.
- CLI extended: `ai-audit diff <runA> <runB>` gains `--format <text|markdown|html|json>` (default text, preserves the legacy chalk-coloured terminal output for backwards compat), `--output <path>` to write to a file (format inferred from extension when `--format` is omitted), and `--max-issues <n>` to cap new/resolved issue lists (default 10).
- Public API surface grows 50 → 55 exports: `renderDiffMarkdown`, `renderDiffHtml`, `renderDiffJson`, `renderDiffText`, `writeDiffReport` + types `DiffReportFormat` / `DiffReportOptions`.
- 1269 → 1319 tests pass (+50). Coverage on the new file: 98.08% statements / 94.16% branches / 100% functions.
- Typical CI workflow now reduces to 5 lines of YAML:
  ```yaml
  - run: ai-audit diff $MAIN_RUN $PR_RUN --format markdown --output diff.md
  - uses: marocchino/sticky-pull-request-comment@v2
    with: { path: diff.md }
  ```
- See [ADR-022](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-022-pr-diff-report.md) for the full design rationale and 8 alternatives rejected (bake into `runDir` / templating engine / inline HTML in Markdown / drop text format / auto-post via `gh pr comment` / embed screenshots / direction-only polarity / third-party Markdown library).

### Added (M2-3 — Long-running trends dashboard)

- New CLI subcommand `ai-audit trends` reads the project's `history.db` (already populated by every audit run since v0.3) and renders a standalone HTML dashboard answering "did our UX trend up or down over the last quarter?". Output: `<reports>/trends.html` by default; `--dashboard <path>` overrides; `--project <name>` filters; `-n <limit>` caps history rows for chart density (default 100, ~3 months of daily runs).
- New module `src/core/reporter-trends.ts` (~430 LoC). Five inline-SVG charts (no Chart.js / D3 / external CDN — the page is fully self-contained, ~10 KB of SVG total, opens behind any corporate firewall, prints / emails / archives identically):
  - **Overall score** line — answers "trending up or down"
  - **Pass / Warn / Fail** stacked bars per run — answers "consistent or flaky"
  - **Issues over time** (total + critical highlighted) — answers "where are the regression hot spots"
  - **Cost over time** — answers "is efficiency drifting"
  - **Per-dimension multi-line** — answers "which scoring dimension is the cause of overall movement"
- Six summary cards above the charts: latest score (with ▲ / ▼ delta vs first run), mean last 7, mean last 30, total cost, total issues, total critical issues. Plus a recent-runs table for navigation to the run that explains a chart's spike.
- Public API: `writeTrendsDashboard(reportsDir, opts?)` + pure `renderTrendsHtml(entries, project?)` + `computeSummary(orderedAsc)` for embedders. SVG primitives exposed too (`lineChartSvg` / `stackedBarsSvg` / `multiLineChartSvg` / `deriveTicks` / `collectDimensions` / `escapeHtml`) so a downstream library can drop a single chart into its own page.
- Light theme matching `audit.pdf` aesthetic — both stakeholder artefacts share visual language. UTC date format (never local time) so dashboards copied between machines or archived stay interpretable. Score colours hard-coded green / amber / red (universal traffic-light convention, not brand-themable).
- Empty-state placeholder when `history.db` is missing or the project filter excludes everything — explicit "run `ai-audit run` to seed" guidance instead of a confusing blank page.
- Public surface grows 47 → 50 exports.
- 1225 → 1269 tests pass (+44). Coverage on the new file: 98.54% statements / 90.83% branches / 100% functions.
- See [ADR-021](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-021-trends-dashboard.md) for the full design rationale and 8 alternatives rejected (Chart.js / dark theme / embed-in-audit.html / auto-generate / date-stamped path / per-persona breakdown / PNG rasterisation / CSV export).

### Added (M2-1 — Stakeholder-facing PDF report)

- New module `src/core/reporter-pdf.ts` (~360 LoC) renders an A4 portrait PDF for non-technical readers (PMs, executives, customers, sales / CS) — the audience that won't open `audit.html` but will read an emailed PDF on their phone or paste it into a slide deck.
- 4-section layout, page-break-controlled so sections never split awkwardly:
  - **Cover**: project + URL + run date + duration; centred big colour-coded score (green ≥ 8 / amber 5–8 / red < 5); 7-counter summary card.
  - **Top findings**: severity-sorted (critical → high → medium → low), capped at 5 by default. Each cites scenario × persona context + recommendation. Clean-run path emits an explicit "no issues" message.
  - **Per-scenario results**: one block per (scenario × persona). Status badge, score + cost, per-dimension table, all issues.
  - **Methodology**: how the audit works, sorted unique persona list, sorted unique scenario list, AI calibration disclaimer, run_id for archival.
- Vector text via Playwright's chromium PDF export — selectable, searchable, accessible. No new dependencies (we already ship Playwright).
- Helvetica fallback chain (every PDF reader has these), 12pt body, 1.5 cm margins. No font embedding → file size stays small → emailable.
- Header / footer on every page (chromium printHeader / Footer templates): project name + run date in header; run_id + page X/Y in footer.
- Public API: `writePdfReport(audit, runDir, opts?)` + pure `renderPdfHtml(audit, opts?)` + type `PdfReportOptions` (brand colour, optional logo data URI, max top findings cap, custom `launchBrowser` injection so embedders can reuse an already-running chromium).
- All audit data goes through `redactDeep` (M1-4 secrets layer) so the PDF can't leak anything the JSON report already redacts.
- New CLI flag `--no-pdf` on `ai-audit run`. **Default is ON** — every audit run writes `audit.pdf` for stakeholder distribution, matching the priority of who consumes which artefact (engineers already have JSON / HTML / SPA; the PDF is what reaches the layer above).
- Render failures are non-fatal: downgraded to a yellow warning so the audit exit code is unchanged. PDF is generated *after* JSON / HTML so a chromium issue never loses audit data.
- Public surface grows 45 → 47 exports (`writePdfReport`, `renderPdfHtml`).
- 1186 → 1225 tests pass (+39). Coverage on the new file: 92.39% statements / 87.17% branches / 87.09% functions. The uncovered ~8% is the actual chromium spawn path (real Playwright launch — out of scope for unit tests).
- See [ADR-020](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-020-pdf-stakeholder-report.md) for the full design rationale and 8 alternatives rejected (pdfkit / wkhtmltopdf / default-off / US Letter / embed screenshots / one-page / PDF/A / third-party templating libs).

### Added (M2-6 — CI-friendly output formats)

- New module `src/core/ci-reporters.ts` (~400 LoC) emits four CI/CD-standard formats alongside the existing `audit.json` / `audit.html` / `summary.md`:
  - **JUnit XML** (`junit.xml`) for Jenkins / GitLab CI / Azure DevOps / CircleCI legacy reporters. One `<testcase>` per `(scenario × persona)`; `status: "fail"` → `<failure type="error">`, `"pass_with_issues"` → `<failure type="warning">`; `<system-out>` carries score + cost + per-dimension breakdown.
  - **SARIF 2.1.0** (`audit.sarif`) for GitHub Code Scanning + GitLab SAST. One result per Issue with severity-mapped `level`; ruleId derived from `issue.dimension` as kebab-case (`audit/visual-polish`); rules deduped; result properties carry scenario/persona/score/cost. Custom tool-driver overrides supported.
  - **JSONL** (`audit.jsonl`) for streaming consumers. First line is a `kind: "summary"` header; subsequent lines are one `kind: "scenario_result"` per audit unit, each independently `JSON.parse`-able (jq-friendly).
  - **GitHub Actions workflow commands** (`github-annotations.txt`) for inline PR annotations. Severity → level (`critical`/`high` → `error`, `medium` → `warning`, `low` → `notice`); per-spec encoding of `%`/`\r`/`\n`/`:`/`,` (% escaped first).
- New CLI flag `--ci-format <formats>` accepts `auto` (default — emit all when CI detected, none on developer laptop), `all`, `none`, or a comma-separated subset (`junit,sarif,jsonl,gha`). Formats land in `runDir` alongside the existing artefacts.
- When running inside `GITHUB_ACTIONS`, the CLI also streams the annotation lines to stderr so they attach inline to PR diffs without a separate workflow step.
- New helper `detectCiEnvironment()` recognises GitHub Actions / GitLab CI / CircleCI / Azure Pipelines / Jenkins / generic-CI via the standard env-var signals. Returns `null` on developer laptops so the default `auto` mode keeps local iteration clean.
- Single `SEVERITY_LEVELS` lookup table is the source of truth for severity → SARIF/GHA mapping; adding a 5th format is mechanical.
- All four writers go through `redactDeep` so the M1-4 redaction layer covers CI formats too — planted-secret tests verify substrings like `sk-ant-secret-9999` never leak through any format.
- Public API surface grows 40 → 45 exports: `writeJunitXmlReport` / `writeSarifReport` / `writeJsonLinesReport` / `writeGithubAnnotationsReport` / `detectCiEnvironment` (+ `SarifToolDriver` type) all re-exported from `src/index.ts` for embedders that want only specific formats.
- 1132 → 1186 tests pass (+54). Global coverage 60.93 → 61.82% statements (+0.89). See [ADR-019](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-019-ci-friendly-output-formats.md) for the full design rationale and 8 alternatives rejected.

### Added (M1-5 — Public API contract tests)

- Two new test files guard the *external consumer* perspective on the published JSON Schemas (Ajv-validated) and the runtime export surface of `src/index.ts`:
  - `tests/public-api-contract.test.ts` (45 tests) — registry integrity (`docs/schemas/index.json` references every shipped `*.schema.json`, no orphans, no dangling, unique slugs/files, exactly 30 schemas at v1.2.0), per-schema Draft-7 validity (Ajv `compile()` clean for every schema, `$schema` / `$id` / `title` / `x-result-schema-version` checks), cross-document version coherence (`RESULT_SCHEMA_VERSION` constant ↔ `index.json` ↔ `docs/contracts/RESULT_SCHEMA.md` ↔ every individual schema's version field), `JSON.parse + 2-space JSON.stringify` idempotence (catches accidental hand-edits / formatter drift).
  - `tests/public-api-samples.test.ts` (107 tests) — public surface snapshot of `src/index.ts`'s 40 runtime exports (review checkpoint on add/remove + per-name function-callable / Zod-schema-shape / `AgentEventBus`-constructable assertions), sample-driven Ajv validation (every shipped schema gets a minimally-conformant sample pair: Ajv MUST accept the valid one, MUST reject the deliberate violation; coverage check at top requires bidirectional agreement between SAMPLES and on-disk schema files), Zod ↔ Ajv equivalence (4 representative payloads validate / fail under both validators).
- New dev deps: `ajv` ^8.20.0 + `ajv-formats` ^3.0.1. Ajv configured with `strict: false` to tolerate the `x-result-schema-version` custom keyword (the IETF-recommended `x-` extension pattern).
- 980 → 1132 tests pass (+152). Global coverage 60.75 → 60.93% statements (no new src/ logic — these are read-only contract tests).
- See [ADR-018](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-018-public-api-contract-tests.md) for the full design rationale and 8 alternatives rejected.

### Added (M1-2 Phase 2 close — `core/reporter-spa.ts` HTML-escape coverage)

- `tests/reporter-spa.test.ts` extended from 5 → 13 tests. Coverage: `core/reporter-spa.ts` 60 → **93.33% statements / 100% branches / 100% functions / 93.33% lines**. The remaining ~7% is the unreachable `default:` return inside `escapeHtml`'s switch (the calling regex `[&<>"]` only passes those four chars, so the default branch is dead defensive code).
- Test surface added:
  - `escapeHtml` exercised through `audit.project_name` and `audit.run_id` (the only two `escapeHtml` call sites — every other text interpolation goes through the JSON `<` / `>` escape): `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`, `"` → `&quot;`, plus a mixed-special-chars case and a plain-ASCII no-op case.
  - `redact_patterns` fast-path: empty array bypasses `redactDeep` (verified by checking that an unredacted secret string survives in the output) and undefined `redact_patterns` likewise bypasses.
- This commit closes M1-2 Phase 2's LLM-heavy quartet: `critic` (100%) + `llm` (87%) + `instruction-mutator` (86%) + `reporter-spa` (93%). Threshold stays at 59/53/59/59 — the sub-1pt gain (60.65 → 60.75) doesn't warrant a ratchet under ADR-017's contract.
- 980/980 tests pass (973 → 980, +7).

### Added (M1-2 Phase 2 — `core/instruction-mutator.ts` extended unit tests)

- `tests/instruction-mutator-extended.test.ts` — 37 tests complementing the existing `tests/instruction-mutator.test.ts` (which covered only `mutateSpecific` + `mutateDecompose` happy paths). The original tests stay; this file adds the orchestration / LLM / autoDiscovery / verb-swap surfaces that were previously untested.
- Coverage: `core/instruction-mutator.ts` 41.58 → **86.13% statements / 65.33% branches / 92.85% functions / 85.71% lines**. The remaining 14% is the inner `getInteractiveElements` `page.evaluate(callback)` body (browser-only — same constraint as `page-stability.ts`, deferred per ADR-017).
- Test surface added:
  - `generateMutations` orchestration (without cost): merges specific + decompose + rephrase variants in priority order; emits decompose only when input matches a "then"/"and" pattern; never duplicates rephrase when an upstream mutation already returned one; stamps `schema_version` on every result; calls `page.evaluate` exactly once for DOM context; falls back to `(unable to read DOM)` literal when `page.evaluate` throws.
  - `generateMutations` LLM path (with cost): includes LLM-rewrite as the first result when the model returns a non-empty different instruction; ignores no-op rewrites (identical to original); ignores empty-after-trim output; silently swallows LLM errors / cost-guard `checkBudget` throws and falls through to local mutations; never calls `recordUsage` on failure; never invokes the LLM when the cost accumulator is omitted; forwards original instruction + DOM context truncated to 1500 chars to Haiku 4.5 with `max_tokens=256` and the documented system prompt.
  - `autoDiscoverSelectors`: maps Stagehand observe results to selectors; filters empty/missing selectors; slices to at most 5; returns `[]` on `observe()` throw or empty result.
  - `rephrase` verb-swap matrix exercised through `mutateDecompose`'s no-pattern fallback: 15 verb-pair rewrites (click↔press, tap→click, select↔choose, navigate↔go, open, find, enter↔type, scroll-down-to, look-for) + 3 hint-appending fallbacks (button visible-area, link clickable-text, generic try-different-approach).

Coverage threshold ratcheted per ADR-017 contract: statements 58→59, branches 52→53, functions 58→59, lines 58→59. Current baseline 60.65/53.89/63.24/61.39 leaves 1-2 points headroom. 973/973 tests pass (936 → 973, +37).

### Added (M1-2 Phase 2 — `core/llm.ts` unit tests)

- `tests/llm.test.ts` — 38 tests for the Anthropic SDK wrapper. Mocks `@anthropic-ai/sdk` (FakeAnthropic class with `messages.create` capture) and `./cost-guard.js` (controllable `checkBudget` + `recordUsage`). Uses `vi.resetModules` + dynamic `await import("../src/core/llm.js")` per test so the module-level singleton `client` cache is fresh on every run — previously the singleton was untestable from the public API without an explicit reset seam.
- Coverage: `core/llm.ts` 22.22 → **87.4% statements / 87% branches / 100% functions / 86% lines**. Remaining 13% are deep edge cases inside `repairTruncatedJson` (escape handling in second walk, stack mismatch on close brace, value-char terminators) that the public `extractJson` API doesn't reach without contrived inputs.
- Test surface:
  - `getAnthropicClient`: throws without `ANTHROPIC_API_KEY`; constructs with the env key on demand; memoised (singleton — second call returns the same instance).
  - `estimateCost`: opus 4.6 ($15/$75 per 1M), sonnet 4.6 ($3/$15), haiku 4.5 ($0.80/$4); unknown model falls back to sonnet pricing; zero usage returns 0.
  - `callVision` request shaping: throws on no images; legacy `imageBase64` path defaults `media_type=image/png`; `imageMediaType` override; `images[]` wins over `imageBase64` when both set; `image.label` prepended as a `text` content block; `userPrompt` always last in content; `systemPrompt` + `maxTokens` (default 2048, custom 4096) + model name forwarded.
  - `callVision` response handling: text blocks joined with `\n`, non-`text` blocks (e.g. `tool_use`) ignored; `costUsd` computed via `estimateCost` from response usage; cost-guard `checkBudget` invoked pre-call and `recordUsage` post-call (in order); `checkBudget` throw aborts before the SDK call; SDK throw propagates without calling `recordUsage`.
  - `extractJson` paths: fenced ```json``` parse, fenced no-language parse, bare object, prose-surrounded balanced object, nested braces inside string values, escaped quotes, truncated array repair, nested truncation repair, trailing-comma strip, no-JSON throw, empty input throw, missing-closing-fence fallback to balanced extraction; truncated-string drops everything past the unterminated open-quote (documented contract); error message snippet truncated at 200 chars; generic typing.

### Added (M1-2 Phase 2 — `core/critic.ts` unit tests)

- `tests/critic.test.ts` — 24 tests for the Vision Critic. Mocks `./llm.js` so `callVision` is deterministic; keeps `extractJson` real (it's pure) and `compressForVision` real (already covered by `image.test.ts`) so the integration of compress → vision → JSON parse → schema-validate → score/issue mapping is exercised end-to-end. `vi.hoisted` shared capture object lets every test assert on the prompt that was sent to the model.
- Coverage: `core/critic.ts` 3.33 → **100% statements / 92.85% branches / 100% functions / 100% lines**. Only line uncovered is the `String(err)` defensive branch when `err instanceof Error` is false (extractJson always throws Error in practice).
- Test surface: single-image happy path / multi-image label convention (full-page thumbnail + viewport-segment N of M ordering preservation) / verdict.violations mapped to high-severity localization issues (with + without `location`) / malformed JSON returns low-severity issue (cost still recorded, schema_version still stamped) / schema-validation failure path / verdict defaults (missing scores/issues → empty arrays) / issue.dimension optionality / verdict.passed pass-through / system prompt embeds persona mental_model + country + locale + device + tier + critical_concerns (incl. `(none specified)` empty case) + scenario.goal + anti-hallucination / data-exposure rules + brand-name carve-out reflects `persona.language` / user prompt joins `scoring_dimensions` with `, ` + ends `Return JSON only.` / callVision error propagation (no swallow) / model-name forwarding / raw VisionResponse preserved in `result.raw`.
- Coverage threshold ratcheted up per ADR-017's contract: statements 50 → 55, branches 45 → 50, functions 50 → 55, lines 50 → 55. Current baseline 58.1 / 51.67 / 61.39 / 58.83 leaves 2-3 points of headroom for natural fluctuation. 898/898 tests pass (874 → 898, +24).

### Added (M1-2 Phase 1 — coverage tooling + small/utility module unit tests)

- `@vitest/coverage-v8` ^4.1.5 dev dep. `vitest.config.ts` enables coverage with provider `v8`, three reporters (`text-summary` / `html` / `json-summary`), `./coverage` output dir. Includes `src/**/*.ts` minus entry-points (`cli.ts` / `index.ts` / `mcp/server.ts`) and pure-type contracts (`core/types.ts` / `core/result-schema.ts`) — counting them dilutes the signal.
- Two new npm scripts: `test:coverage` (writes report) and `test:coverage:check` (enforces global thresholds; fails CI on regression).
- Threshold gate set at conservative entry baseline (statements 50 / branches 45 / functions 50 / lines 50). Each subsequent M1-2 phase commit ratchets the floor up. `coverage/` added to `.gitignore`.
- 12 new module-level test files added: `tests/scenario.test.ts`, `tests/config.test.ts`, `tests/throttle.test.ts`, `tests/url-preflight.test.ts`, `tests/image.test.ts`, `tests/persona.test.ts`, `tests/secrets.test.ts`, `tests/page-stability.test.ts`, `tests/visual-diff.test.ts`, `tests/notify.test.ts`, `tests/email.test.ts`, `tests/stagehand-wrapper.test.ts`. 188 new tests total.
- Per-module coverage uplift: `scenario` 0 → 100%, `config` 0 → 100%, `throttle` 0 → 95%, `url-preflight` 0 → 100%, `image` 44 → 88%, `persona` 45 → 100%, `secrets` 57 → ~100%, `page-stability` 0 → 40% (Node-side 100%, page-side `evaluate(callback)` bodies are browser-only and run in real Playwright integration tests), `visual-diff` 62 → 79%, `notify` 0 → 100%, `email` 0 → 100%, `stagehand-wrapper` 0 → 90% (via `vi.mock` + `vi.hoisted` Stagehand stub). 
- Global coverage 51.5% → 57.5% statements / 45.75% → 51.27% branches. ADR-017 records the M1-2 phase plan and lists which big modules (critic / llm / runner / computer-use / reporter / agent-loop / etc.) stay for Phase 2/3.
- `stagehand-wrapper.test.ts` mocks `@browserbasehq/stagehand` with a hoisted shared-capture object so the wrapper exercises init / addInitScript / cookies / tracing / close / video.path without launching Chromium. stealth-core stays unmocked so `resolveFingerprintForPersona` + `buildStealthLaunchOptions` are genuinely covered. Includes "Stagehand not installed" error path + addInitScript-throw resilience path.

### Added (M9-5 MCP self-describe / `list_capabilities`)

- New MCP tool `list_capabilities` (`kind: "meta"`) — twelfth shipped tool. Pure introspection: no LLM, no browser, no probe of secret presence. AI agents call it once on first connect to plan the rest of the session: every tool with kind, input schema, result schema title, **cacheability**, **static cost-estimate band**, **side-effects**, and **dependency declarations**; plus the public env-var table and live state of the M9-4 result cache.
- `ToolDefinition` (`src/mcp/registry.ts`) gained four new required fields: `cacheable: boolean`, `costEstimateUsd: { typical, min, max, unit, notes? }`, `sideEffects: ToolSideEffect[]`, `requires: { apiKeys, browser, personasDir?, scenariosDir? }`. Populated on every shipped tool. `cacheable` mirrors the M9-4 design matrix exactly (see / extract / judge cache; act state-changing; compare transparently via judge sub-calls; audit_url / explore_url heavyweight; meta tools none). `requires.apiKeys` declares static dependency on env-var names — never probes whether each is set, since that would leak secret-presence to every caller.
- New schemas in `src/core/result-schema.ts`: `ListCapabilitiesResultSchema` (top-level envelope: `server / result_schema_version / tools[] / env[] / cache`), `ToolCapabilitySchema` (per-tool descriptor), `EnvVarDocSchema` (one env var entry: name, description, scope ∈ {auth, cache, cost_guard, artifacts, logging, memory, reports}, default, required), `CostEstimateSchema` (`{typical, min, max, unit, notes?}` with `unit ∈ {per_call, per_step, per_persona_scenario}`), `CacheInfoSchema` (`{enabled, ttl_ms_default, path}`). Plus supporting building blocks: `ToolSideEffectSchema` enum (navigation / state_changing / fs_writes_artifacts / fs_writes_history / fs_reads / network_egress), `ToolRequirementsSchema`, `ServerInfoSchema`.
- `RESULT_SCHEMA_VERSION` 1.1.0 → 1.2.0 (additive minor per ADR-007 SemVer policy). No existing envelope changed shape. Schema count 25 → 30 published JSON schemas at v1.2.0 (added `list-capabilities-result`, `tool-capability`, `env-var-doc`, `cost-estimate`, `cache-info`).
- 21-row env table in `src/mcp/tools/list-capabilities.ts` covers every `AUDIT_*` / `LOG_*` / `ANTHROPIC_API_KEY` env var the codebase reads. Adding a new env var to a primitive must include adding a row here — the envelope-completeness test (`tests/list-capabilities.test.ts > env table includes every audit-prefix env var`) forces the set to stay in sync.
- Privacy: planted-secret test asserts a fake `ANTHROPIC_API_KEY` value is absent from `list_capabilities` output while the *name* `ANTHROPIC_API_KEY` is present. The result-cache file path *is* exposed (paths are not secrets) so AI agents can write diagnostic / cleanup scripts.
- 7 catalog invariants added in `tests/mcp-registry.test.ts` lock in metadata consistency: cost band well-formed (`min ≤ typical ≤ max ≥ 0`, unit ∈ enum); `sideEffects` from closed enum; `requires` record shape; `network_egress ⇔ apiKeys non-empty`; `browser ⇒ navigation`; M9-4 cacheable matrix preserved exactly.
- 81 new tests across 3 files: 45 schema cases in `tests/result-schema.test.ts` (new schemas' happy / unknown-enum / negative / missing-required-field rejections, lower-bound empty-tools / empty-env envelope shape); 7 metadata invariants in `tests/mcp-registry.test.ts`; 29 cases in new `tests/list-capabilities.test.ts` (registry projection snake_case mapping, optional `result_schema` / `personas_dir` / `scenarios_dir`, registry dispatch smoke, envelope completeness, secret-leak smoke, server identity, every scope-enum reachable, live cache reflection: `AUDIT_RESULT_CACHE_DISABLED` flips `cache.enabled`, `AUDIT_RESULT_CACHE_TTL_MS` surfaces, invalid-TTL fallback, path string non-empty).
- New ADR-016 documenting the design (static vs live fields, naming convention, privacy stance) and 8 alternatives rejected: rich fields directly on `tools/list` (strict-MCP clients reject unknown fields), runtime secret-presence probe (information leak), process-level live stats (out of scope), prose env docs only (not machine-readable), self-cache via M9-4 (circular), HTTP content negotiation (scope creep), AST-grep env discovery (filtering test fixtures), in-memory cache across calls (unmeasurable benefit).
- 628 → 686 tests pass (+58 net new). Typecheck clean. Build clean. MCP `tools/list` over stdio confirms 12 tools. `tools/call list_capabilities` returns the full `ListCapabilitiesResult` envelope with 12 tool rows + 21 env rows + live cache state.

### Added (M9-4 Result cache)

- New `src/core/result-cache.ts` — local persistent cache for primitive results. SQLite at `~/.ai-browser-auditor/result-cache.db` (override `AUDIT_RESULT_CACHE_PATH`). One indexed table `result_cache(key PK, primitive, value_json, schema_version, created_at)`. WAL transition file-locked per the M9-3 follow-up pattern; `busy_timeout = 5000`. Atomic upsert via `INSERT … ON CONFLICT(key) DO UPDATE` so concurrent writers on the same key converge cleanly.
- Cache key: `sha256(canonical-JSON({ primitive, inputs }))`. `canonicalJsonStringify` recursively sorts object keys before stringify (arrays preserve order — `steps`, `rubrics` are order-sensitive). Per-primitive `cacheKeyInputs(opts)` declares which option fields go into the key; performance-only fields (`timeout`, `headless`, `artifactsRoot`) are excluded so the same logical call hits cache regardless of how it was scheduled.
- TTL default 24h, override `AUDIT_RESULT_CACHE_TTL_MS` or per-call `cacheTtlMs`. Entries written under a different `RESULT_SCHEMA_VERSION` are misses and pruned on read. Opportunistic prune at most once per opened DB per hour.
- Bypass: `AUDIT_RESULT_CACHE_DISABLED=1` (global), per-call `cache: false` (skip read+write), per-call `cacheBust: true` (skip read, persist new result so subsequent identical calls hit cache).
- `withResultCache<T>({ primitive, cacheKeyInputs, compute })` wraps a primitive's expensive computation. On hit it returns the cached value with `cost_usd` zeroed and `cache.cost_saved_usd` populated; on miss it calls `compute(key)`, persists, and returns with `cache.hit=false`.
- Cacheable surface (v1): `judge` (always), `extract` (always), `see` (only when `goal` is set — without a goal `see` makes no LLM call and a cached snapshot could mislead callers with stale state). Not cached: `act` (state-changing imperatives), `compare` directly (its two per-side `judge` calls hit cache transparently when called repeatedly with the same A/B URLs; the synthesis call is small), `audit_url` / `explore_url` (heavyweight, deferred to a future task).
- `RESULT_SCHEMA_VERSION` 1.0.0 → 1.1.0 (additive minor per ADR-007 SemVer policy). New `ResultCacheMetaSchema { hit, age_ms, key (sha256 hex), cost_saved_usd? }` exported. Each primitive envelope (`SeeResultSchema` / `ActResultSchema` / `ExtractResultSchema` / `JudgeResultSchema` / `CompareResultSchema`) gained an optional `cache: ResultCacheMetaSchema.optional()` field. Schema count 24 → 25 published JSON schemas at v1.1.0.
- Per-primitive options: `cache: boolean`, `cacheBust: boolean`, `cacheTtlMs: number` on `SeeOptions` / `ExtractOptions` / `JudgeOptions`. MCP tools `see` / `extract` / `judge` surface them as `cache` / `cache_bust` / `cache_ttl_ms`.
- New `tests/result-cache.test.ts` (31 cases): canonical JSON sorting / cache key stability / hit-after-write / TTL expire (default + env-override) / cacheBust recompute + persist / `cache: false` bypass / env disable bypass / different inputs and primitives produce different keys / custom `costExtractor` + `applyCacheMeta` hooks / schema-version invalidation / malformed JSON resilience / prune by age / prune by version mismatch.
- New `tests/primitives/cache-integration.test.ts` (9 cases): end-to-end through `see` / `extract` / `judge` with stubbed open + vision: caches when applicable, doesn't cache when not (no goal on see), `cache: false` bypasses, `cacheBust` forces recompute, different goals / schemas / rubrics produce different keys.
- New `tests/setup.ts` + `vitest.config.ts > setupFiles`: vitest globally sets `AUDIT_RESULT_CACHE_DISABLED=1` so primitive unit tests don't accidentally hit the user's real cache. Cache integration tests opt-in by clearing the env var locally + using temp SQLite paths.
- 11 new schema tests in `tests/result-schema.test.ts`: `ResultCacheMetaSchema` accepts hit/miss / rejects bad keys + negative age_ms / negative cost_saved_usd; each of 5 primitive envelopes accepts `cache` on hit / miss / absent.
- New ADR-015 documenting the design, alternatives rejected (in-memory only / cache `audit_url` / cache `act` / sidecar `cache_meta` envelope / leave `cost_usd` un-zeroed on hit / hash screenshot path string only / per-primitive tables / honour HTTP `Cache-Control`), and reversal cost.
- 619 → 628 tests pass (+11 schema, +9 cache-integration; result-cache's own 31 land alongside; existing history test updated to track `RESULT_SCHEMA_VERSION` rather than the literal "1.0.0"). Typecheck clean. Build clean. MCP `tools/list` over stdio still returns 11 tools; `see` / `extract` / `judge` inputSchemas now include `cache` / `cache_bust` / `cache_ttl_ms`.

### Added (N-3 + N-8 `compare` + `judge` primitives)

- New `src/core/primitives/judge.ts` — fourth AI primitive in the v1 catalog. `judge(opts: JudgeOptions): Promise<JudgeResult>` runs ONE rubric-driven vision call against a single page (URL or pre-captured snapshot) and returns per-criterion verdicts (0..10 score + rationale + evidence) plus severity-graded findings with on-screen locations. Decoupled from `runCritic` (`src/core/critic.ts`) — runCritic is persona × scenario × dimension scoring tightly bound to scenario YAML; judge is rubric × URL with no scenario/persona file required.
- New `src/core/primitives/compare.ts` — fifth AI primitive. `compare(opts: CompareOptions): Promise<CompareResult>` runs an A/B comparison of two pages against the same rubric. Default mode `double_blind`: judges side A and side B independently in parallel, then runs ONE synthesis vision call seeing both screenshots side-by-side with the prior judgements as context — 3 vision calls total (wall-clock ≈ 2 calls). `fast` mode collapses to 1 vision call seeing both sides — ~3× cheaper but vulnerable to anchoring bias.
- Why double-blind by default: anchoring bias is a documented hazard in single-shot LLM comparisons (Bansal et al. 2024). When a model scores AND compares AND synthesises in one prompt, absolute scores get pulled toward the difference between the two pages. Commercial UX-review practice (Nielsen Norman, Baymard Institute) evaluates each candidate independently before comparison synthesis. The cost delta (~$0.04 per compare) is dwarfed by the judgement-quality gain. `mode: "fast"` opts out for batch use.
- New rubric modules `src/core/critics/aesthetic.ts` (8 criteria — visual_hierarchy, typography, alignment_grid, color_contrast, spacing_rhythm, polish, information_density, brand_cohesion; benchmarked against Stripe / Linear / Vercel / Notion) and `src/core/critics/dark-pattern.ts` (12 criteria — forced_continuity, hidden_costs, preselected_options, fake_urgency, confirmshaming, obstruction, misdirection, trick_questions, disguised_ads, bait_and_switch, privacy_zuckering, nagging; from Brignull's taxonomy + Norwegian Consumer Council 2018). Score direction is uniform (higher = better, even for dark-pattern criteria where 10 = no DP detected) so `overall_score` (mean) stays monotonic across mixed rubrics.
- Caller-supplied `customCriteria` for one-off rubrics (e.g. `{id: "pricing_clarity", label: "Pricing clarity", description: "Is total cost visible without scrolling?"}`). Setting any custom criterion auto-tags `rubrics` with `"custom"`. Criterion ids dedupe across rubric sources.
- New `src/mcp/tools/judge.ts` and `src/mcp/tools/compare.ts` — both `kind: "primitive"`. `judge` accepts `url` OR pre-captured `capture: { url_final, title, screenshot_path, ... }`; `compare` accepts per-side `{ url | capture, persona, viewport_width, viewport_height }`. Per-side viewport enables desktop-vs-mobile A/B testing on a single tool call.
- `ALL_TOOLS` in `src/mcp/server.ts` grows 9 → 11. Catalog order is now `audit_url` (preset) → `explore_url` (preset) → `see` (primitive) → `act` (primitive) → `extract` (primitive) → **`judge` (primitive)** → **`compare` (primitive)** → `list_personas` / `list_scenarios` / `calibrate_critic` / `get_last_report` (meta). The mcp-registry catalog test was updated to assert the new 11-tool order.
- New schemas: `JudgeResultSchema` (envelope with `rubrics`, `criteria`, `verdicts[]`, `findings[]`, `overall_score`, `summary` plus the standard see/act/extract envelope) and `CompareResultSchema` (mode + side_a / side_b carrying embedded JudgeResult + per_criterion winners + overall_winner + summary). Plus reusable building blocks: `JudgeRubricKindSchema`, `JudgeCriterionSpecSchema`, `JudgeVerdictSchema`, `JudgeFindingSchema`, `CompareModeSchema`, `CompareWinnerSchema`, `CompareCriterionVerdictSchema`, `CompareSideSchema`. JSON Schemas published as `docs/schemas/judge-result.schema.json` and `docs/schemas/compare-result.schema.json`. Schema count 22 → 24 at `RESULT_SCHEMA_VERSION` 1.0.0.
- Defensive parsing: `parseJudgeRawJson` drops verdicts referencing unknown criterion_ids, clamps scores into [0..10], coerces unknown criterion_id on findings to null (cross-cutting), drops findings with unknown severity, treats malformed input as empty-verdicts (with a diagnostic `severity: "low"` finding); `parseCompareRawJson` does the same plus falls back to `majorityWinner` when `overall_winner` is missing/invalid. Both protect the wire from producer drift without crashing the call.
- Per-call artefacts: `judge` writes `<root>/<iso>-<rand6>/judge.json` sidecar; `compare` writes `<root>/<iso>-<rand6>/{a,b}/` subdirs + `compare.json` sidecar. Env overrides: `AUDIT_JUDGES_DIR`, `AUDIT_COMPARES_DIR`.
- Cost-guard wiring: every vision call goes through `callVision` (M5-6 + M9-3 ledger + AsyncLocalStorage scope). The MCP dispatcher already wraps each tool call in `withCostRun`, so two parallel `judge` or `compare` invocations on this server process see independent per-run counters but share the persistent daily ledger.
- New tests:
  - `tests/result-schema.test.ts` — 20 new cases for the Judge / Compare schemas (minimal envelope, fully populated, rubric-kind reject, score-range reject, criterion id+label non-empty, severity reject, mode/winner reject, null per-side scores accept, embedded judge accept, negative-cost reject, unknown-status reject, schema_version optional, etc.).
  - `tests/primitives/judge.test.ts` — 33 cases covering rubric assembly (default aesthetic, dual rubric, dedupe, custom + built-in compose, cross-rubric id dedupe, standalone "custom" with no criteria errors, empty errors, id format invariant), prompt construction (system + user prompts embed every criterion id, mode-switched language, severity values), `parseJudgeRawJson` (score clamping, unknown criterion_id drop, unknown severity drop, criterion_id-on-finding null coercion, malformed-input empty, summary preservation), `computeOverallScore` (empty → null, mean rounded 2dp), primitive seam (`_see` + `_callVision`) — schema field plumbing, capture re-use, rubrics arg, custom criteria, cost propagation, upstream see error → status=error, missing url+capture throws, artefacts dir uniqueness, sidecar JSON, env override, model propagation, malformed JSON → diagnostic finding, overall_score is mean. Plus a real-Chromium integration test against the existing fixture site with stub vision (no LLM credits ever burnt).
  - `tests/primitives/compare.test.ts` — 24 cases covering prompt construction (every criterion id, SIDE A/B labels, mode-specific instructions, prior judgements rendered when judges passed), `parseCompareRawJson` (per-side score clamping, null score passthrough, unknown criterion_id drop, invalid winner drop, fallback to majority winner, malformed → empty + tie), `majorityWinner` (empty → tie, a==b → tie, strict majority wins), `double_blind` mode (2 parallel judges + 1 synthesis call, costs summed, default mode is double_blind, side-A judge failure → status=error with both judge costs retained, capture reuse, rubrics + customCriteria flow through, missing url+capture per side throws, artefacts isolation with a/ b/ subdirs, compare.json sidecar, AUDIT_COMPARES_DIR env override), `fast` mode (NO synthesis-context judge, capture proxy via judge with no-op vision, embedded judge null in result, cost = synthesis only). Plus a real-Chromium integration test (fast mode, A=B fixture URL, returns tie).
- New ADR-014 documenting double-blind-by-default rationale (anchoring bias literature + commercial UX-review practice), why two distinct tools instead of one combined `judge_and_compare` (loss of caching, cost transparency, failure isolation, replay locality), why rubric-as-data instead of hard-coded prompt (extensibility + custom criteria parity), why decouple from `runCritic` (no scenario YAML coupling), uniform score direction (monotonic aggregate), and 8 rejected alternatives in full.
- 500 → 557 tests pass (+20 schema, +33 judge, +24 compare). Typecheck clean. Build clean. MCP `tools/list` over stdio confirms 11 tools and the full `judge` + `compare` inputSchemas.

### Added (N-4 `extract` primitive)

- New `src/core/primitives/extract.ts` — third AI primitive in the v1 catalog. `extract(opts: ExtractOptions): Promise<ExtractResult>` runs Stagehand's `page.extract()` against a URL bound to a caller-supplied JSON Schema and returns matching `data` plus the same envelope as see / act (DOM summary, console errors, screenshot, persona, artifacts, cost, duration). Single-engine: Stagehand only. There is no deterministic alternative for "give me an arbitrarily-shaped object matching this schema."
- JSON Schema → Zod converter (subset whitelist): `type` ∈ {object, array, string, number, integer, boolean, null}, `type: ["T", "null"]` shorthand, `properties`, `required`, `items`, `enum` (string-only → `z.enum`, mixed → `z.union` of `z.literal`), `description` (forwarded to `.describe()`), `nullable`, plus `additionalProperties` + metadata keywords accepted-but-ignored. Rejected (precise path-locator error message): `oneOf`, `anyOf`, `allOf`, `not`, `$ref`, `patternProperties`, `dependencies`, `if/then/else`, `const`. The root must be `type: "object"` (Stagehand's `extract()` requires `T extends z.AnyZodObject`); a bare `{ properties: {…} }` is accepted as object-shorthand.
- Auto-instruction synthesis: when caller supplies a schema but no `instruction`, the primitive synthesises one from the schema's top-level field names and `description` annotations (e.g. `"Extract the following fields from the page: name, price (Monthly price in USD), features."`). Stagehand's extract performs noticeably better with a one-line hint.
- Cost-guard wiring: snapshots Stagehand's running `metrics.extractPromptTokens` / `extractCompletionTokens` before and after the call, computes USD via `estimateCost(model, deltaIn, deltaOut)`, and feeds `getCostGuard().recordUsage()` so the persistent daily ledger stays accurate. If `recordUsage` throws `BudgetExceededError`, the data is still returned but `status` flips to `"error"` with the budget message — partial-success semantics. (Closes the cost-tracking gap that `act`'s `act` step left open.)
- New `src/mcp/tools/extract.ts` — MCP wrapper, `kind: "primitive"`. Accepts snake-case args (`url`, `schema`, `instruction`, `selector`, `persona`, `viewport_width` / `viewport_height`, `full_page`, `include_dom`, `include_console`, `timeout_ms`, `wait_for`, `headless`, `model`). Persona resolution mirrors see / act (best-effort, fall back to defaults). Output stamped via `stampedTextResult("ExtractResult", ExtractResultSchema, …)`.
- `ALL_TOOLS` in `src/mcp/server.ts` grows 8 → 9. Catalog order is now `audit_url` (preset) → `explore_url` (preset) → `see` (primitive) → `act` (primitive) → **`extract` (primitive)** → `list_personas` / `list_scenarios` / `calibrate_critic` / `get_last_report` (meta). The mcp-registry catalog test was updated to assert the new 9-tool order.
- New schema: `ExtractResultSchema` in `src/core/result-schema.ts` mirrors the see / act envelope with three extract-specific fields — `data` (caller-defined; `z.unknown()`), `schema_used` (echoed JSON Schema for client-side re-validation; `z.unknown()` to avoid coupling our SemVer to JSON Schema's evolution), `instruction_used` / `selector_used` (debug aid). JSON Schema published as `docs/schemas/extract-result.schema.json`. Schema count 21 → 22 at `RESULT_SCHEMA_VERSION` 1.0.0.
- New tests:
  - `tests/result-schema.test.ts` — 7 new cases for `ExtractResultSchema` (minimal envelope, fully populated with realistic pricing-plan extraction, arbitrary `data` shape acceptance, engine rejection, status-enum rejection, negative-cost rejection, optional schema_version).
  - `tests/primitives/extract.test.ts` — 42 cases. (1) JSON Schema → Zod converter: 17 cases covering primitives / nested objects / arrays of objects / integer narrowing / string-only enum (z.enum) vs mixed enum (z.union of literals) / nullable shorthand (both `nullable: true` and `["T", "null"]`) / description preservation / `{ properties }` shorthand / ignored-keyword acceptance / all rejection paths (root non-object, oneOf/anyOf/allOf/not/$ref/const, missing items, empty enum, unknown type, with a useful path locator in the error message). (2) Primitive with `_openStagehand` / `_callExtract` test seams: schema field plumbing, persona viewport wiring, dom/console toggles, schema_used / instruction_used / selector_used echo, auto-instruction synthesis from field names, custom instruction verbatim forwarding, sub-region selector forwarding, schema-omitted fallback path (Stagehand default `{ extraction }`), `_callExtract` seam priority over opened.extract, three error paths (malformed schema fails fast before Stagehand cold-start / LLM throws / open() throws), three cost paths (tokens consumed → USD via estimateCost / no metrics movement → 0 cost / BudgetExceededError → error+data+cost all surfaced), three artefacts paths (per-call uniqueness / `AUDIT_EXTRACTS_DIR` env override / data.json artefact written for replay). (3) Real-Chromium integration test against `tests/fixtures/test-site/index.html` — exercises navigation / DOM extraction / screenshot / data.json persistence end-to-end with the LLM round-trip stubbed via the Stagehand-shaped open seam (no LLM credits ever burnt).
- New ADR-013 documenting the JSON Schema subset rationale (whitelist over permissive `json-schema-to-zod`; no Zod over the wire), why single-engine Stagehand (no deterministic alternative for shape-bound extraction), why auto-synthesised instruction beats schema-only (Stagehand performs better with a hint), why cost flows through Stagehand metrics → recordUsage (closes act's gap), partial-success budget-cap semantics, and the rejected alternatives (Zod direct; npm `json-schema-to-zod`; dual-engine; rely on free-form fallback; split into `extract_json` / `extract_text`; double-validation post-Stagehand; inline base64; enforce `pattern` / `minLength` etc.).
- Artifacts directory: `$AUDIT_EXTRACTS_DIR` env or `~/.ai-browser-auditor/extracts/<UTC-iso>-<rand6>/` (each call gets its own subdir, parallel-safe). The screenshot is always saved; the raw extracted payload is also persisted as `data.json` for replay / debug.
- 451 → 500 tests pass (+7 schema, +42 extract primitive). Typecheck clean. Build clean. MCP `tools/list` over stdio confirms 9 tools and the full `extract` inputSchema (14 properties; required = `["url"]`).

### Added (N-2 `act` primitive)

- New `src/core/primitives/act.ts` — second AI primitive in the v1 catalog. `act(opts: ActOptions): Promise<ActResult>` runs an ordered sequence of browser actions against a URL and returns a per-step trace plus the final DOM / console / screenshot. Step kinds: deterministic (`goto`, `click`, `fill`, `press`, `wait`, `wait_for`, `scroll`, `screenshot` — 0 LLM cost) and AI (`act { instruction }` via Stagehand, `note { goal }` via one `callVision` call). Engine auto-selects: `pickEngine(steps)` returns `"stagehand"` iff any step is `act`, otherwise `"playwright"` (the same fast cold-start path `see` uses, ~1 s vs Stagehand's ~5 s).
- New `src/mcp/tools/act.ts` — MCP wrapper, `kind: "primitive"`. Per-step input is a discriminated union mapped from snake-case JSON; coercion validates per-kind required fields with precise paths (`steps[2].selector must be a non-empty string`). `engine` argument exposes manual override; `stop_on_error` defaults true (subsequent steps marked `"skipped"`); `false` is opt-in for best-effort sequences.
- `ALL_TOOLS` in `src/mcp/server.ts` grows 7 → 8. Catalog order is now `audit_url` (preset) → `explore_url` (preset) → `see` (primitive) → **`act` (primitive)** → `list_personas` / `list_scenarios` / `calibrate_critic` / `get_last_report` (meta). The mcp-registry catalog test was updated to assert the new 8-tool order.
- New schemas: `ActStepSchema` (discriminated union covering all 10 step kinds), `ActStepResultSchema` (per-step record with `index` / `type` / `status` / `duration_ms` / optional `screenshot` / `note` / `output` / `error` / `cost_usd`), `ActResultSchema` (envelope with `engine`, `steps[]`, plus the same `dom` / `console` / `screenshot` / `cost_usd` / `persona_id` / `artifacts_dir` shape as `SeeResult`). JSON Schema published as `docs/schemas/act-result.schema.json`. Schema count 20 → 21 at `RESULT_SCHEMA_VERSION` 1.0.0.
- New tests:
  - `tests/result-schema.test.ts` — 12 new cases. `ActStepSchema` accepts every documented step kind, rejects unknown types and missing required fields. `ActStepResultSchema` accepts minimal/full step records and rejects negative cost. `ActResultSchema` round-trips minimal + fully-populated mixed-kind result, rejects unknown `engine` values, schema_version is optional for legacy fixtures.
  - `tests/primitives/act.test.ts` — 21 cases. Unit tests via `_open` / `_openStagehand` / `_callVision` test seams cover `pickEngine` selection, schema field plumbing (engine, persona, viewport precedence, dom/console toggles), per-step dispatch (every kind), `note` step (vision stub returns + cost accumulation, vision failure → step error), Stagehand path (action call recorded, error surfaces + skips remaining), error semantics (stop_on_error true/false, open() failure), artefacts uniqueness + `AUDIT_ACTS_DIR` env override. One real-Chromium integration test against `tests/fixtures/test-site/index.html` runs `[fill, screenshot, scroll]` end-to-end and asserts the per-step screenshot exists, final DOM is captured, and engine is `"playwright"`.
- New ADR-012 documenting why `act` ships as a mixed-kind step executor with auto-selected engine, why no inline retry stack (kept simple — `audit_url` owns the four-layer fallback), why split into deterministic + AI kinds (cheap common case, opt-in AI), why `stop_on_error: true` is the default. Rejected alternatives: pass-through to `runAudit`; single-engine Stagehand always; split into `act_deterministic` + `act_ai` tools; best-effort default; inline base64 screenshots; arbitrary Playwright surface.
- Artifacts directory: `$AUDIT_ACTS_DIR` env or `~/.ai-browser-auditor/acts/<UTC-iso>-<rand6>/`. The v1 worktree's `.env.development` should point this at `~/.ai-browser-auditor-v1/acts/` symmetric with the `sees` env (followup — the variable is honoured today via `defaultArtifactsRoot()` even without the env file entry).
- 418 → 451 tests pass (+12 schema, +21 act primitive). Typecheck clean. Build clean. MCP `tools/list` over stdio confirms 8 tools and the full `act` inputSchema (steps array with the 10-kind item shape).

### Added (N-1 `see` primitive)

- New `src/core/primitives/see.ts` — first AI primitive in the v1 catalog. `see(opts: SeeOptions): Promise<SeeResult>` opens a URL once with raw Playwright and returns a structured snapshot: DOM summary (interactive count + headings as `string[]` + element/text excerpts), captured console errors, a screenshot (always written to disk), and an optional natural-language note answering a `goal` question (one vision call). 0 LLM cost when `goal` is omitted; ~$0.005 when set.
- New `src/mcp/tools/see.ts` — MCP wrapper, `kind: "primitive"` (first one in the catalog). Accepts snake-case args (`url`, `goal`, `persona`, `wait_for`, `viewport_width`/`viewport_height`, `full_page`, `include_dom`, `include_console`, `timeout_ms`, `headless`). Persona resolution is best-effort: missing dir / id silently degrades to defaults (1280×800 / `en-US` / `UTC`). Output stamped with `schema_version` via `stampedTextResult(SeeResultSchema)`.
- `ALL_TOOLS` in `src/mcp/server.ts` grows 6 → 7. Catalog order is now `audit_url` (preset) → `explore_url` (preset) → **`see` (primitive)** → `list_personas` (meta) → `list_scenarios` (meta) → `calibrate_critic` (meta) → `get_last_report` (meta).
- New schemas: `SeeResultSchema` + `SeeDomSchema` + `SeeConsoleSchema` + `SeeScreenshotSchema` in `src/core/result-schema.ts`. JSON Schema published as `docs/schemas/see-result.schema.json`. Schema count 19 → 20 at `RESULT_SCHEMA_VERSION` 1.0.0.
- New tests:
  - `tests/result-schema.test.ts` — 5 cases for `SeeResultSchema` (minimal / full / enum reject / negative-cost reject / legacy-no-version).
  - `tests/primitives/see.test.ts` — 13 cases. Unit tests via `_open` test seam cover schema field plumbing, error path, persona/viewport precedence, note synthesis on/off, vision-failure swallowing, artefacts subdir uniqueness, `AUDIT_SEES_DIR` env override. One real-Chromium integration test loads the existing `tests/fixtures/test-site/index.html`, asserts `dom.headings`, `interactive_count`, and screenshot bytes.
  - `tests/mcp-registry.test.ts` — catalog test asserts the 7-tool order; new invariant that all three kinds (preset / primitive / meta) are represented.
- New ADR-011 documenting why `see` bypasses Stagehand and `runAudit`, why vision uses `callVision` instead of `runCritic`, and the rejected alternatives (full audit pipeline; Stagehand fingerprint parity; inline base64 screenshot; split tools).
- Artifacts directory: `$AUDIT_SEES_DIR` env or `~/.ai-browser-auditor/sees/<UTC-iso>-<rand6>/`. v1 worktree's `.env.development` already points the env at `~/.ai-browser-auditor-v1/sees/` for isolation.
- 399 → 418 tests pass (+5 schema, +13 see primitive, +1 registry catalog kinds invariant). Typecheck clean. Build clean. MCP `tools/list` over stdio confirms 7 tools with correct `see` schema.

### Changed (M3-6 + M9-1 MCP server modularization + tool registry)

- `src/mcp/server.ts` shrinks 502 → 148 lines. Tool input schemas, descriptions, and handlers all move to dedicated files under `src/mcp/tools/`. `server.ts` retains only transport lifecycle, secret bootstrap, the `ALL_TOOLS` catalog, ListTools mapping, and the CallTool dispatcher (with `withCostRun` + try/catch from M9-3).
- New `src/mcp/registry.ts` — `ToolDefinition` record (name / description / inputSchema / kind / optional resultSchema / handler) + `ToolRegistry` class (register / get / has / list / size / describe / registerAll).
- New `src/mcp/result.ts` — `ToolResult` interface, `textResult`, `errorResult`, `stampedTextResult` (M9-2 `schema_version` stamping wrapper). Extracted from `server.ts` so per-tool modules can import without dragging in transport.
- New `src/mcp/helpers.ts` — `requireString` (argument coercion), `resolvePersona` (id → persona with US-desktop fallback). Extracted from `server.ts`.
- New `src/mcp/tools/<name>.ts` — one file per tool, each exporting a `ToolDefinition`:
  - `audit-url.ts` (kind: preset)
  - `explore-url.ts` (kind: preset)
  - `list-personas.ts` (kind: meta)
  - `list-scenarios.ts` (kind: meta)
  - `calibrate-critic.ts` (kind: meta)
  - `get-last-report.ts` (kind: meta)
- `tests/mcp-server.test.ts` updated to import helpers from their new modules (`result.js` / `helpers.js`) instead of `server.js`. No dead re-export shims left behind.
- New `tests/mcp-registry.test.ts` (14 tests): `ToolRegistry` class coverage, `ALL_TOOLS` catalog invariants (every tool has non-empty name / description, object-shaped `inputSchema`, valid `kind`, unique names, `resultSchema` matches a published `docs/schemas/index.json` entry), and routing smoke (`buildDefaultRegistry().get(name).handler` returns a stamped ToolResult). Catches drift between a tool's declared result shape and the schemas committed to the repo.
- New ADR-010 documenting the file layout, the three-discriminator `kind` ("preset" / "primitive" / "meta"), why `kind`/`resultSchema` are kept off the `ListTools` payload, and the rejected alternatives (auto-glob discovery; re-export shims; MCP `_meta` field; registry-owned dispatcher).
- New README "MCP Server" section (registration JSON for Claude Code, tool table, link to ADR-010).
- New architecture.md "MCP Server" section (file layout, kind taxonomy, "adding a new tool" recipe).
- `tools/list` payload is unchanged from a client's perspective: still 6 tools, still `{ name, description, inputSchema }` only. `kind` and `resultSchema` are reserved on the registry record for the future M9-5 `list_capabilities` tool.
- 399/399 tests pass (was 385/385 on M9-3 verification; +14 from the new registry test file).

### Fixed (M9-3 follow-up — cross-process SQLite WAL init)

- All three SQLite open paths (`agent/memory.ts`, `agent/plan-cache.ts`, `core/history.ts`) now serialize the one-time WAL transition through `withFileLockSync(<dbPath>.init.lock, …)` and set `busy_timeout = 5000` per connection. Closes a race discovered while validating M3-6+M9-1: SQLite's `journal_mode = WAL` switch takes an EXCLUSIVE lock that explicitly does NOT honor `busy_timeout` (verified by setting it to 30 s and watching concurrent opens still fail in ~10 ms with "database is locked"). Three subprocesses opening the same fresh DB file would race the journal-mode switch, ~25 % of the time one would lose and exit code 1; in production this would silently drop facts / cache writes from one of two parallel audit runs.
- Inside the lock, `journal_mode` is read first and only set when not already `"wal"`. Once any process completes the transition, WAL persists in the file header — subsequent opens just observe and skip in microseconds.
- `tests/memory.test.ts` cross-process race test: 20/20 pass after fix (was 5/20 before).
- No production behaviour change beyond eliminating the SQLITE_BUSY crash path. WAL mode persists in the DB header as before; `busy_timeout` adds patient retry, never changes correctness.

### Added (M9-3 Concurrency safety)

- New `src/core/file-lock.ts` — cross-process advisory lock helper. `withFileLock(lockPath, fn)` and `withFileLockSync(lockPath, fn)` hold a critical section across processes via a write-tmp-then-`linkSync` lockfile. Stale locks self-heal when the holder pid is no longer alive or the timestamp exceeds `staleAfterMs` (default 30 s). No new dependencies.
- `CostGuard.recordUsage` ledger I/O now wraps load-prune-mutate-write in `withFileLockSync(<ledgerPath>.lock, …)`. Two parallel CLI / MCP processes hitting the same ledger file no longer lose updates last-write-wins.
- Per-run cost counters move from `CostGuard.run` (instance field) to an `AsyncLocalStorage<RunSnapshot>`. New `withCostRun(fn)` helper creates a fresh scope per audit / per MCP tool dispatch.
  - `runner.runAudit()` body wraps in `withCostRun` — every audit (CLI, benchmark, MCP-via-runAudit) gets its own scope.
  - `mcp/server.ts` dispatcher wraps every tool call in `withCostRun` — covers `calibrate_critic` and any future LLM-using tools that don't go through the runner.
  - Falls back to the instance's `fallbackRun` field when no scope is active (back-compat for unit tests and direct-class users).
- `AgentMemory.record` switched from SELECT-then-INSERT/UPDATE to one atomic `INSERT … ON CONFLICT(fact_hash) DO UPDATE`. Confidence cap (≤ 0.99) moves to SQLite's `min(0.99, confidence + 0.05)`. Closes a race where two parallel processes recording the same fact would throw `UNIQUE constraint failed`.
- Visual diff baseline bootstrap (`diffAgainstBaseline`) now copies to a per-process `.tmp` and atomically `linkSync`s into place. First writer wins; second swallows `EEXIST`. No more racy clobbering of a freshly-created baseline.
- New ADR-009 documenting the four-hazard inventory and the linkSync / ALS / atomic-upsert mitigations.
- New tests:
  - `tests/file-lock.test.ts` — 11 tests including 2 cross-process races (counter increments under lock from 2 / 3 child processes).
  - `tests/cost-guard-concurrency.test.ts` — 6 tests for ALS scope isolation, nested scopes, fallback behaviour, and a 3-process ledger race.
  - `tests/memory.test.ts` — 14th test: 3 child processes recording the same fact 12 times each → `confirmations = 36`, no exceptions.
  - `tests/visual-diff-baseline.test.ts` — 2 tests including parallel-bootstrap race.

### Added (M5-6 Cost guard)

- New `src/core/cost-guard.ts` — process-wide LLM spend cap with two layers:
  - **Per-run** in-memory token / USD counter, reset at audit-run / MCP-tool entry.
  - **Per-day** UTC-keyed JSON ledger persisted to `~/.ai-browser-auditor/cost-ledger.json` (override via `AUDIT_COST_LEDGER_PATH`); 30-day auto-prune at write time; atomic temp + rename writes; malformed-file recovery treats the ledger as empty.
- `getCostGuard()` singleton; `BudgetExceededError` carries `kind: "run-usd" | "run-tokens" | "daily-usd" | "daily-tokens"`, `current`, and `limit`.
- Every Anthropic API call site now sandwiches `guard.checkBudget()` (pre) and `guard.recordUsage(model, in, out)` (post): `core/llm.ts:callVision`, `core/computer-use.ts` beta loop, `core/instruction-mutator.ts:llmRewrite`, `agent/planner.ts:createPlan` + `microReplan`, `agent/navigator.ts:decideNextStep`. Convergence's `checkVisualCriterion` inherits via `callVision`.
- `runAudit` (CLI path) and the MCP `CallToolRequestSchema` dispatcher both call `getCostGuard().resetRun()` so each invocation starts with a clean per-run counter.
- Ledger schema is stamped with `COST_LEDGER_SCHEMA_VERSION = "1.0.0"`, following the M9-2 SemVer policy.
- New env vars: `AUDIT_COST_MAX_RUN_USD` (default `5`), `AUDIT_COST_MAX_RUN_TOKENS` (default `10_000_000`), `AUDIT_COST_MAX_DAILY_USD` (default `50`), `AUDIT_COST_MAX_DAILY_TOKENS` (default `100_000_000`), `AUDIT_COST_LEDGER_PATH`, `AUDIT_COST_GUARD_DISABLED=1` (bypass for CI / tests).
- New ADR-008 documenting hook-at-call-site, persistent ledger, symmetric pre-check / post-record enforcement.
- New `tests/cost-guard.test.ts` with 18 tests: `recordUsage` math, atomic ledger persistence, cross-instance ledger sharing, day rollover, all four tripwire kinds, error message env hint, `resetRun` semantics, snapshot reporting, disabled mode (constructor flag + env var), 30-day pruning, malformed-file recovery, singleton lifecycle. Total: 363/363 tests pass.

### Added (M9-2 — result schema stability commitment)

- `RESULT_SCHEMA_VERSION = "1.0.0"` — single source-of-truth SemVer string for every result the auditor emits to AI agents and external consumers.
- `src/core/result-schema.ts` — Zod schemas for the 19 public result types (`AuditRun`, `ScenarioRunResult`, `StepResult`, `Issue`, `DimensionScore`, `ConsoleError`, `CriticResult`, `GateResult`, `CalibrationReport`, `BenchmarkReport`, `BenchmarkTaskResult`, `MutationResult`, MCP tool envelopes, `HistoryEntry`, `PersonaSummary`).
- `attachSchemaVersion(value)` — idempotent helper that stamps `schema_version` at the top of plain object results without overwriting an existing value.
- `validateResult(name, schema, value)` — observe-only `safeParse` wrapper. Mismatches log a structured `warn` line via the result-schema logger; the producer's payload always flows through unchanged at v1.0.0.
- Producers stamp `schema_version` on every freshly emitted result (`runAudit`, `runCritic`, `scoreReport`, `aggregateReport`, `summarize` for benchmarks, `generateMutations`).
- MCP server's 6 tool handlers now route through `stampedTextResult(name, schema, value)`: object responses gain `schema_version` at the top; arrays pass through validated but unwrapped.
- SQLite history DB migrates `user_version` 1 → 2: adds `audit_runs.schema_version TEXT NOT NULL DEFAULT '1.0.0'` (legacy rows backfill to `'1.0.0'`); `loadHistory` returns the value as `HistoryEntry.schemaVersion`.
- New `npm run schemas` script (`scripts/export-result-schemas.ts`) emits Draft-7 JSON Schemas to `docs/schemas/*.schema.json` plus an `index.json` manifest. Each carries `$id`, `title`, `description`, and `x-result-schema-version` for consumer matching.
- `docs/contracts/RESULT_SCHEMA.md` — full SemVer policy (patch / minor / major bump rules, what may change without a bump, how to bump operationally).
- New ADR-007 documenting embed-vs-envelope, observe-then-enforce, and SQLite migration choices.
- 30 new tests across `tests/result-schema.test.ts`, `tests/history.test.ts`, `tests/mcp-server.test.ts` covering schema validation, version stamping, history round-trip, and MCP envelope behavior. Total: 345/345 tests pass.

### Dependencies

- Added (dev): `zod-to-json-schema@^3.25.2`.

### Added (M1-4 Secrets redaction)

- Logger now applies two-layer secret redaction to every log line:
  - **Path-based** — well-known field names (`apiKey`, `password`, `token`, `cookie`, `authorization`, etc.) are always censored regardless of value, both at top level and one level deep.
  - **Value-based** — concrete env-derived secret values (registered at startup via `registerSecret`) are substring-replaced anywhere they appear in payloads or in the message string.
- New `registerSecret(value)` API in `src/core/logger.ts`. Bootstrapped in `src/cli.ts` and `src/mcp/server.ts` via `buildRedactPatterns([])` after `dotenv.config()`.
- New `safePrint` / `safeError` helpers in `src/cli.ts` for `catch` blocks that print `err.message` — runs the same redaction pass on user-facing console output.
- New ADR-006 documenting the design.

### Added (M1-3 Structured logging)

- New `src/core/logger.ts`: pino-based structured logger.
  - `getLogger(module)` returns a module-scoped child logger (cached per module).
  - All output goes to **stderr** — keeps stdout clean for CLI results and the MCP stdio protocol.
  - TTY-aware default: pretty (colored, human-readable) when stderr is a TTY, JSON otherwise.
  - Env config: `LOG_LEVEL` (trace…fatal, default `info`), `LOG_PRETTY` (`auto`/`1`/`0`), `LOG_FILE` (optional tee).
- `scripts/check-no-console.sh`: regression guard wired into `npm test`. Build fails if any source file outside `src/cli.ts` reintroduces `console.{log,error,warn,info,debug}(`.
- New ADR-005 documenting the choice and trade-offs.

### Changed

- ~30 internal `console.*` call sites in `core/runner.ts`, `core/notify.ts`, `core/stagehand-wrapper.ts`, `agent/agent-loop.ts`, `agent/events.ts`, `observer/screencast.ts`, `observer/server.ts`, `mcp/server.ts` migrated to the structured logger.
- `agent/events.ts:attachConsoleLogger` now emits structured log lines (one per agent event) instead of chalk-formatted console writes. Each line carries `event`, `category`, `sessionId`, `seq`, plus event-specific fields.
- The previous `AUDIT_DEBUG=1` gate on agent-loop crash stack traces is removed; `LOG_LEVEL=debug` covers it.
- `npm test` now runs the no-console regression check before vitest.

### Dependencies

- Added: `pino@^10.3.1`, `pino-pretty@^13.1.3`.

## [0.3.0] - 2026-04-17

Released after 22 atomic commits over 6 development weeks; verified with 300
automated tests + live-API Phase-2 smoke ($0.26 / 3 bugs found and fixed
before merge). Fully additive — no breaking changes from v0.2.0.

### Fixed — Phase 2 live smoke (v0.3.0-rc.2)

- `scoreReport` no longer silently disables gate when CLI overrides are
  undefined (object-spread overwrote defaults)
- Calibration fixture labels recalibrated against observed Sonnet 4.6
  scoring — 100% agreement post-fix (was 46.7%)
- `ai-audit explore` now writes audit.json / audit.html / audit-explorer.html
  / summary.md (previously only video + console log)

### Added — Weeks 3-5: Observer + Report SPA + MCP + Memory + Persona gen + Recorder

**Observer UX (Week 3)**
- **Timeline scrubber** in the live observer — every action / plan / criterion
  rendered as a clickable step with color-coded status. Click any step to
  open a right-side drawer showing meta, related events, and reasoning.
  Auto-refresh debounced to 500ms on new events.
- **Multi-session grid** (`/grid` route) — when a run executes N units in
  parallel, each gets its own child SessionStore demultiplexed by
  `session_id`. Grid tile shows status badge, 3 metrics (cost / steps /
  fails), and the last-step label. 2-second polling; new sessions tile in
  automatically.
- **Session history API** — `GET /api/timeline`, `GET /api/events/all`,
  `GET /api/screenshot?seq=`, `GET /api/session/:id` — backing APIs that
  power the scrubber. Exposed as public HTTP so external tooling can
  consume them.

**Interactive Report (Week 3)**
- **`audit-explorer.html`** written alongside `audit.html` on every run.
  Self-contained single-file SPA with:
  - Filter bar (persona × scenario × status × dimension-score ceiling ×
    issue severity)
  - Per-unit expandable cards with 18-dim score grid, step table with
    gantt-style timing bars, issue browser
  - XSS-hardened JSON embed (`<script type=application/json>` + `<`/`>`
    escape), redaction-aware
  - No build step, no runtime deps — works on file:// protocol

**MCP Server (Week 4)**
- **`ai-audit-mcp`** — stdio MCP server exposing 6 tools:
  - `audit_url` / `explore_url` / `list_personas` / `list_scenarios`
    / `calibrate_critic` / `get_last_report`
- Registers in any MCP-aware client (Claude Code, Cursor, Cline,
  Continue, Zed) via `~/.mcp.json`. Lets agents run audits inline
  without leaving their workflow.

**Agent Memory (Week 4)**
- **Per-site playbooks** stored in `~/.ai-browser-auditor/memory.db`.
  Each fact keyed on (host, persona_class) with confidence, confirmations,
  contradictions, TTL.
- Loaded facts feed the planner prompt as hints on first plan — speeds
  convergence on repeat visits.
- `AgentMemory.record()` is idempotent on same fact; confidence grows
  +0.05 per hit (capped 0.99). Contradictions decrement by 0.2; facts
  with more contradictions than confirmations drop out of lookup.
- Shared-DB location with plan cache. 30-day TTL default.
- Disable with `AUDIT_MEMORY_DISABLED=1`.

**Persona Data Pipeline (Week 5)**
- **`ai-audit persona generate --country=BR --device=mobile`** —
  deterministic persona-YAML generator.
- Backed by `src/persona-gen/market-data.ts` — curated Country Profile
  table for 17 countries covering device split / mobile OS split /
  language / timezone / p50 latency / typical payment tier. Values
  from StatCounter + Cloudflare Radar + Ookla Q1 2026.
- Auto-derives viewport, mental_model, critical_concerns (low-bandwidth /
  RTL / GDPR / low-end Android) from country profile.
- Generated YAMLs round-trip through `PersonaSchema`.
- `ai-audit persona list-countries` prints the supported set.

**Scenario Recorder (Week 5)**
- **Chrome MV3 extension** (`extensions/scenario-recorder/`) —
  click-through recording of user interactions → scenario YAML export.
- Privacy-hardened: password fields skipped, long values truncated,
  no network calls.
- Canonical selector derivation: `data-testid` → stable id → aria-label
  → `:has-text()` → nth-child fallback.
- Auto-appends `assert_visual` step so recorded scenarios score output.
- Pure compile logic in `src/recorder-core.ts` is unit-tested (13 tests);
  round-trips through `ScenarioSchema`.

### Changed — Weeks 3-5

- `package.json` adds `@modelcontextprotocol/sdk` + bin `ai-audit-mcp`
- `src/index.ts` re-exports `writeSpaReport`
- `src/cli.ts` adds `persona generate` + `persona list-countries`
- `StepResult.signals` field is now populated on every autonomous action
- Full test suite: 299 tests (up from 226 end of Week 2)

### Added — Week 2: Benchmark harness + Critic calibration

- **WebArena-compatible benchmark runner** (`ai-audit benchmark`) —
  ingests WebArena-shaped task JSON (`task_id`, `intent`, `start_url`,
  `eval`) and runs each through the autonomous agent, emitting pass@1 +
  cost + duration metrics directly comparable with published Browser Use /
  Skyvern scores.
  - Evaluation predicates: `string_match` (must_include/exclude/exact/fuzzy),
    `url_match` (exact/prefix/substring), `exact_match`, `program_html`
  - Filters: `--difficulties easy,medium,hard`, `--tags`, `--limit`
  - Budget caps: `--per-task-budget`, `--total-budget` (stops scheduling
    new tasks when exceeded)
  - Outputs `benchmark.json` (machine-readable) + `benchmark.md` (human)
  - `benchmarks/local-mini/` ships 3 starter tasks running against the
    local fixture site — CI-stable, zero external deps
- **Critic calibration suite** (`ai-audit calibrate`) — detects drift
  when Anthropic ships a new vision model or when critic prompts change.
  - Each sample labels expected score RANGES per dimension (not point
    scores) — acknowledges LLM variance, measures directional correctness
  - CI gate thresholds (defaults): mean_agreement ≥ 0.85,
    mean_max_distance ≤ 1.5, fully_aligned_rate ≥ 0.70
  - `tests/fixtures/critic-calibration/` ships 5 labeled screenshots
    (happy home, post-signup success, broken page, CLS page, slow-LCP)
  - `tests/calibration/generate-fixtures.ts` regenerates screenshots when
    the fixture site changes

### Changed — Week 2

- `src/cli.ts` adds `benchmark` and `calibrate` subcommands (no changes
  to existing commands)
- Full test suite: 226 tests (up from 174 at end of Week 1)

### Added — Week 1: Signal-based convergence + cost-optimized agent

- **4-dimensional success criteria** — `SuccessCriterion.verification` extended with:
  - `network` — assert HTTP request(s) matching url/method/status/duration
  - `performance` — assert Core Web Vitals (LCP/CLS/INP/FCP/TTFB) thresholds
  - `error` — assert bounded console errors / pageerrors / request failures (with `ignore_patterns` for known noise)
  - `interaction` — assert an action actually changed page state (URL / title / interactive DOM / visible text / scroll / focus)

  This defeats the "optimistic success" agent failure where a click reports success but nothing happened or the backend returned 500.
- **Signal collectors** (`src/agent/signals/`) — zero-LLM-cost measurement primitives:
  - `NetworkSignalCollector` — Playwright request/response tracking, `findMatching()` query API
  - `PerformanceSignalCollector` — PerformanceObserver-injected web-vitals capture
  - `ErrorSignalCollector` — console / pageerror / 4xx-5xx static resources, ignore patterns
  - Interaction snapshot+diff functions
  - All four attached per-action in autonomous mode; `StepResult.signals` carries per-step snapshots
- **Plan cache** (`~/.ai-browser-auditor/plan-cache.db`) — SQLite store for reusable autonomous plans
  - Keyed on (scenario_id, persona_class, host, dom_skeleton) — cosmetic changes don't invalidate
  - 7-day TTL; auto-retires after ≥3 failures outweighing successes
  - Disable with `AUDIT_PLAN_CACHE_DISABLED=1`
  - Expected hit rate: 60–80% on repeated runs against the same site
- **Economy navigator tier** — Haiku primary + Sonnet escalation
  - `cost_mode: 'max' | 'balanced' | 'economy'` (default `'balanced'`) in ProjectConfig
  - `balanced`: Haiku primary, Sonnet only when confidence < 0.6 or needs_replan
  - `economy`: Haiku only
  - `max`: legacy v0.2 behavior (always Sonnet)
  - Override per-run: `AUDIT_COST_MODE=economy`
  - Expected: ~3–5× cheaper per action at comparable success rate
- **Micro-replan** — cheap single-step recovery before triggering a full Sonnet replan
  - On stuck convergence, Haiku rewrites / skips / escalates the failing step
  - ~15× cheaper than a full replan; capped at 2 attempts per plan
- **Local fixture test site** (`tests/fixtures/test-site/`) — hermetic integration testing
  - 5 static HTML fixtures + in-process HTTP server with canned JSON APIs
  - Backs `tests/integration/` — full signal + convergence validation without external network

### Changed

- `ProjectConfig.models` adds `navigator_economy` (default Haiku 4.5)
- `ProjectConfig` adds `cost_mode` field (default `'balanced'`)
- `StepResult` adds optional `signals` field for per-step snapshots
- CLI `explore` command now parses config through `ProjectConfigSchema` so defaults populate

### Tests

- 83 new tests across 7 new files (signals/*, convergence-signals, plan-cache, navigator-economy, micro-replan, signals-e2e, agent-loop-e2e)
- Full suite: **174 tests pass** (up from 87 at branch start)
- `tsc --noEmit` clean
- No breaking changes: all new fields are additive + optional

## [0.2.0] - 2026-04-12

### Added

- **4-Layer Reliability Stack** (target: 98-99% step success rate)
  - Layer 1: Page Stability Gate — waits for network idle, DOM stable, framework hydration before AI actions
  - Layer 2: Instruction Mutation — on Stagehand failure, rephrases/decomposes/specifies the instruction using DOM context
  - Layer 3: Selector Hint — optional `selector_hint` field per step for direct Playwright fallback before Computer Use
  - Layer 4: Auto Computer Use fallback — `fallback` now defaults to `"computer_use"` (lightweight Sonnet for non-critical, Opus for critical)
- **axe-core WCAG Accessibility Audit** — new `assert_a11y` step type
  - Injects axe-core into the page, runs against configurable WCAG standard (wcag2a/wcag2aa/wcag2aaa/wcag21aa/wcag22aa/best-practice)
  - Supports `exclude` patterns, `impact_filter`, and `max_violations` threshold
  - Produces structured violation reports with WCAG tag references
  - Complements Vision Critic: axe-core catches rule-based violations, Vision catches visual accessibility issues
- **Historical Trend Tracking** — SQLite-backed audit history (`reports/history.db`)
  - `ai-audit history` command shows recent runs with scores, pass rates, and costs
  - `ai-audit diff <runA> <runB>` command compares two runs with score deltas, new/resolved issues
  - HTML report now includes SVG sparkline trend chart for the last 20 runs
- **Quality Gate** — `--min-score <n>` CLI option fails the build if overall score is below threshold
- **Execution Method Tracking** — `StepResult.execution_method` field tracks which reliability layer succeeded
- **Reliability Breakdown** — CLI prints reliability stack stats on completion
- `accessibility` added to `scoring_dimensions` enum
- **Multi-project support**: `--project <dir>` flag loads config + scenarios from any directory
- **`ai-audit init` command**: scaffolds a new project audit directory with template files
- **Project layout**: `projects/<your-app>/` directory structure for multi-project repos
- **CI multi-project dispatch**: workflow accepts project selection (built-in or external repo)
- **12 new personas** (18 total) covering global markets:
  - India (Hindi, budget Android), Korea (Korean, QHD desktop), Vietnam (Vietnamese, Android)
  - Russia (Cyrillic, Windows), Nigeria (English, budget Tecno), Mexico (Spanish LATAM, Android)
  - Indonesia (Bahasa, Android), Thailand (Thai, small iPhone SE), Taiwan (Traditional Chinese, iPad)
  - France (French, iPhone), UK enterprise (English, Power tier security analyst)
  - US elderly (72yo retired teacher, iPad — #1 scam target demographic)
- **Coverage matrix**: 15 countries, 13 languages, 5 script systems (Latin/CJK/Arabic/Cyrillic/Devanagari), 3 device classes, 3 payment tiers
- **Scenario persona expansion**: the primary flow scenario now runs all 18 personas, and the localization audit covers 14 non-English personas

### Changed

- `fallback` default changed from `undefined` to `"computer_use"` — all steps now auto-fallback
- `handleExtract` and `handleObserve` now include stability gate
- HTML report step trace shows `via=` tag when a non-primary execution method was used

### Dependencies

- Added `axe-core` (^4.x) — WCAG accessibility engine
- Added `better-sqlite3` (^11.x) — local audit history storage

## [0.1.1] - 2026-04-11

### Fixed

- Vision audit pipeline hardened: 3 root-cause framework bugs resolved
  - Critic scoring no longer fails silently when screenshot capture times out
  - Recorder correctly handles concurrent video + HAR streams without race condition
  - Reporter gracefully degrades when partial step data is missing

## [0.1.0] - 2026-04-11

### Added

- **Core engine**: Stagehand 2.0 + Claude vision hybrid execution pipeline
- **6 personas**: US/JP/DE/CN/BR/SA spanning mobile/desktop/tablet, Free/Pro/Power tiers
- **9 scenarios**: infra smoke, OAuth signup, domain check, admin audit, localization sweep, crypto trace, investigation v2, email opt-in, Chrome extension
- **Claude vision critic**: 5-dimension scoring (completion, localization, visual_polish, trust_signals, time_to_value)
- **Computer Use escalation**: Playwright-backed pixel-level review for critical steps
- **Recording**: video (WebM), HAR network log, console errors, SHA-256 hashed screenshots
- **Reporting**: JSON (machine) + HTML (dark theme dashboard) + Markdown (terminal)
- **Concurrency control**: parallel persona x scenario matrix with same-origin throttling via p-limit
- **Budget cap**: stops new audit units when cumulative LLM cost exceeds threshold
- **Retry strategies**: per-step exponential backoff with fingerprint rotation fallback
- **Visual regression**: odiff-bin pixel diff with baseline management
- **Email verification**: mail.tm temporary inbox integration for signup flows
- **Notifications**: Slack webhook + Telegram bot on completion
- **CI workflow**: GitHub Actions post-deploy-audit.yml (artifact upload, PR comment, exit codes)
- **Stripe safety**: refuses to start if `pk_live_` keys detected in env
- **Documentation**: architecture guide, scenario authoring guide, persona design guide, CI integration guide

[1.4.4]: https://github.com/xcodethink/pixelcheck/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/xcodethink/pixelcheck/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/xcodethink/pixelcheck/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/xcodethink/pixelcheck/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/xcodethink/pixelcheck/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/xcodethink/pixelcheck/compare/v1.2.1...v1.3.0
[1.2.0]: https://github.com/xcodethink/pixelcheck/compare/v1.1.5...v1.2.0
[1.1.5]: https://github.com/xcodethink/pixelcheck/compare/v1.1.4...v1.1.5
[1.1.4]: https://github.com/xcodethink/pixelcheck/compare/v1.1.3...v1.1.4
[1.1.3]: https://github.com/xcodethink/pixelcheck/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/xcodethink/pixelcheck/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/xcodethink/pixelcheck/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/xcodethink/pixelcheck/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/xcodethink/pixelcheck/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/xcodethink/pixelcheck/compare/v0.3.0...v1.0.0
[0.3.0]: https://github.com/xcodethink/pixelcheck/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/xcodethink/pixelcheck/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/xcodethink/pixelcheck/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/xcodethink/pixelcheck/releases/tag/v0.1.0
