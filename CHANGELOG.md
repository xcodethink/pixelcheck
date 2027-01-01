# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [5.0.4] - 2027-01-01 — two small fixes; tool names and result fields are unchanged

### Fixed

- A step that opens a tab in Firefox, or in WebKit on macOS and Windows, says
  so on a busy machine too. It waited 0.1 s for the tab, which could come
  later than that: the next step told of it, and a `tab` step that closes it
  found none. It now waits for as long as the step itself took, at least 0.1 s
  and at most 0.5 s. On a machine that is not busy nothing takes longer.
- An address that holds a password and was cut short, by the browser in an
  error message or for the text beside a control in `refs`, is shown without
  what was left of the password. The same goes for the beginning of a password
  that `fill_secret` typed, where a text was cut in the middle of it.

### Known limits

- The limits listed under 5.0.3, 5.0.2 and 5.0.0 apply as well.

### How this release was checked

- The package was compared with 5.0.3 file by file: only the parts named above
  differ. What `tools/list` returns is the same, character for character.
- It was installed into an empty project, without an API key, next to 5.0.3:
  `refs` of a page with addresses, and four links that open a tab, in WebKit,
  Firefox and Chromium, over MCP. The replies of the two versions were compared.
- On a Mac kept busy on purpose, the tab was asked for up to 0.4 s after the
  click in WebKit, and never later than 0.7 times what the click took. Of four
  rounds of eight clicks each, two failed with the code of 5.0.3 and none with
  this one.
- The new tests of the fixes were run on the code of 5.0.3 too, where they fail.
- **Not checked by hand**: a busy machine with Windows. The tests run there.

## [5.0.3] - 2026-12-31 — text size and contrast in numbers, and small fixes; tool names and result fields are unchanged

### Changed

- The README begins with a moving picture of a real run and what PixelCheck is
  good at, and shows four questions with the answers an AI gave.
- The setup samples for Cursor and Claude Desktop have no API key in them any
  more. Most tools need none; the README says which do.
- `dom.summary` ends with `[Small or Faint Text]` when the page has text
  smaller than 12 px or with less contrast than WCAG AA asks for: the smallest
  and the faintest, each with its number. An AI that did an audit itself was
  asked to judge text size and contrast, and no reply said what they are. A
  text over a picture, or over anything whose colour is not certain, gets no
  number.
- `judge` with dark patterns: when one was found (a score below 5), the
  summary names it before anything else and says that the overall score is an
  average. A page with a paid option ticked in advance could get 5 of 10 with
  nothing next to it. How the score is made is unchanged.
- The name of a checkbox, a radio button or a switch is shown with up to 200
  characters in `refs` and `dom.summary`. It was cut at 80, like the names of
  other controls, and what was cut off was the end of the sentence one agrees
  to: the price, or how to cancel.
- `see` with `zoom` on a checkbox, a radio button or a switch shows its label
  too. It showed the empty box, without what one agrees to.
- A shell command that finds no open page says which project it looked in, when
  PixelCheck also runs for another one. It only said that no page is open,
  also when the page was open and the command was given in another folder.

### Fixed

- The folder of a process that was killed is deleted with its owner record
  last, also on Windows while a file in it is open. A deletion cut short at
  that moment left a folder that nobody would delete.

### Known limits

- A page gets no contrast in `[Small or Faint Text]` where it is not certain
  what is painted behind a faint text. Of 20 public pages that were compared
  with axe-core, two had faint text that axe-core named and this did not.
- The limits listed under 5.0.2 and 5.0.0 apply as well.

### How this release was checked

- The package was compared with 5.0.2 file by file: only the parts named above
  differ. What `tools/list` returns is the same.
- It was installed into an empty project, without an API key, next to 5.0.2:
  each change above was tried on a checkout page, over MCP or in a shell, and
  the replies of the two versions were compared. `see` ran in Chromium and
  Firefox, and `act` in Firefox.
- The contrasts named on 20 public pages were compared with axe-core. One was
  named on 8 of them: 7 are the same as axe-core's, and the eighth, which
  axe-core left undecided, was worked out from the two colours.
- **Not checked by hand**: the folder of a killed process on Windows. The
  tests for it run there.

## [5.0.2] - 2026-12-30 — small fixes after 5.0.1; tool names and result fields are unchanged, `see` accepts more for `zoom`

### Added

- `see`: a close-up (`zoom`) can be of a control named by its number (`ref`,
  in a `session`) or by what it is (`find`), as in a step of `act`, not only by
  a selector or an area. In a shell: `pixelcheck see --zoom e8`.
- `pixelcheck open` and `pixelcheck see`: `--no-full-page` takes a picture of
  only the part in view.

### Changed

- Ten built-in personas had a background from another kind of product: nine
  were worried about online fraud, one wanted tools for crypto contracts. In
  an audit of an ordinary site they looked for things such a site has no
  reason to have. They now have an ordinary background. Their ids, names,
  devices, languages and settings are the same. **Scores and issues of audits
  with these personas can differ from earlier ones**: `br-portuguese-free-desktop`,
  `id-indonesian-free-mobile`, `in-hindi-free-android`,
  `kr-korean-pro-desktop`, `mx-spanish-free-mobile`, `ng-english-free-android`,
  `ru-russian-free-desktop`, `sa-arabic-pro-mobile`, `th-thai-free-mobile`,
  `us-english-senior-tablet`.
- **`explore_url` no longer passes when a success criterion was missed.** Its
  `status` came from the issues and the steps alone, so it could be `pass`
  next to an entry in `criteria_missed`. It is now `pass_with_issues` at best,
  with and without an API key. `pixelcheck explore`, and scenarios with a goal
  in `pixelcheck run`, have the status they had.
- The HTML report of `explore_url` shows the whole goal, and each success
  criterion with whether it was met and, when your AI judged, why. It showed
  the first characters of the goal, and no criteria.

### Fixed

- `act` and `pixelcheck fill`: an empty text empties the field. It was refused
  as missing, and nothing said how to clear a field. In a test written from
  such a session, a password field that was emptied is emptied too.
- `pixelcheck open` and `pixelcheck see`: the help said that `--full-page` takes
  the whole page, which they always do. The option is still accepted.
- The guide for assistants (`pixelcheck skills get`) names `explore_url` and
  `pixelcheck close --all`.

### Development

- The documentation generator uses a version of `minimatch` without the two
  known weaknesses. The published package never contained it.

### Correction

- The notes of 5.0.1 say that in Firefox and WebKit a page that never finishes
  arriving and that a script sends elsewhere is waited for until the time
  limit. That holds only while the page has not said which text encoding it
  uses and has sent no text yet: these two browsers do not run its scripts
  before that. With an encoding in the `Content-Type` header or in a
  `<meta charset>`, the page it was sent to is shown, as in Chromium.

### Known limits

- `pixelcheck explore`, and a scenario with a goal in `pixelcheck run`, can
  still end as `pass` with a missed criterion. The criteria that were missed
  are in `agent_summary` in `audit.json`.
- The limits listed under 5.0.0 apply as well.

### How this release was checked

- The package was compared with 5.0.1 file by file: only the parts named above
  differ. In what `tools/list` returns, `zoom` of `see` has two more
  properties, and nine descriptions are worded differently.
- It was installed into an empty project, without an API key: `see` in Chromium
  and Firefox, `act` in Firefox and `judge` over MCP, and in a shell a picture
  of only the part in view and a close-up of a link by its name.
- An exploration of the page in docs/demo that missed one of its two criteria
  ended as `pass_with_issues`, and its report was looked at in a browser.
- The new tests of the fixes were run on the code of 5.0.1 too, where 15 of
  them fail.
- **Not checked**: how much the scores of real audits move with the ten
  personas, and an exploration by a real model. The tests of the latter use
  stubbed replies.

## [5.0.1] - 2026-12-29 — fixes for Firefox, Linux and audits by a model; tool names, arguments and result fields are unchanged

### Changed

- **A page the model says does not pass is no longer reported as passed.** In
  an audit by a model (with an API key), a visual check passed when all its
  scores were good, even if the model also said that the page does not pass. It
  is now a warning at least, the scenario reads "passed with issues" and
  `pixelcheck run` ends with code 2. When the model named no issue, the
  report says so. Audits judged by the AI that calls PixelCheck are not
  affected: such a verdict has no such field.
- The SBOM attached to a release is in CycloneDX 1.7 (was 1.6).

### Fixed

- Firefox: a page that went elsewhere while it was still arriving, to an
  address without content (204) or to a download, was now and then reported as
  not opened, in up to 2 of 100 tries, and `act` took more than a minute to
  say so. It is now shown as it is, as in the other tries.
- The scroll before a full-page screenshot did not end on a page that had no
  `<body>` yet, and was waited for until its limit of 15 seconds.
- Linux: the browser kept by the shell commands (`pixelcheck open` and the
  others) stayed open after its terminal was closed when nothing collected the
  ended shell, as in a container whose first process does not do that. It now
  closes within seconds, as elsewhere.

### Removed

- Four internal modules that nothing in PixelCheck used: `debug-log`,
  `min-repro`, `plugin` and `verbosity` in `src/core/`. They were not exported
  from the package and no command or tool called them. A program that loads
  one of these files by its path inside `dist/` has to stop doing so.

### Documentation

- The README starts with an example, one text to paste into an AI assistant,
  and things to ask it. The comparison with other tools is new, because the
  old one said that they have no MCP server, which was no longer true. Success
  rates that had not been measured are gone. The page in the example is in
  [docs/demo](https://github.com/xcodethink/pixelcheck/tree/main/docs/demo).
- The README no longer lists `PIXELCHECK_VERBOSITY`, `PIXELCHECK_DEBUG_LOG` and
  `--debug-log`. The two variables had no effect, and the flag did not exist.
  To see more or less, use `LOG_LEVEL`; to keep the log in a file, `LOG_FILE`.

### Known limits

- In Firefox and WebKit, a page that never finishes arriving and that a script
  sends elsewhere is waited for until the time limit, and reported as timed
  out. Chromium shows the page it was sent to.
- `pixelcheck open` and `pixelcheck see` always take a picture of the whole
  page. The help says that only `--full-page` does. On a tall page, a banner
  that sticks to the bottom of the screen is then drawn in the middle. For the
  screen alone: `pixelcheck call see '{"session":"default","full_page":false}'`.
- The limits listed under 5.0.0 apply as well.

### How this release was checked

- The package was compared with 5.0.0 file by file: besides the texts, only the
  parts named above differ. What `tools/list` returns is the same, character
  for character.
- It was installed into an empty project, without an API key, and called over
  MCP: `see` in Chromium and Firefox, `act` in Firefox, and `judge`.
- The Firefox case ran 860 times after the fix. None was slow, none failed.
- The Linux case is tested with a real process that ended and was not
  collected, not with a container and a terminal that is closed.
- Two AI assistants that had not been told about it looked at the page in
  docs/demo with the shell commands, one as a customer on a phone and one as a
  persona. Each found the 4 problems that had been put in.
- **Not checked with a real model**: the change to audits by a model. Its tests
  use stubbed replies.
- The 25 tasks and the pages that hide instructions were not run again: nothing
  they cover has changed.

## [5.0.0] - 2026-12-27 — an AI reviews pages without a key; browsers stay open; tests run and are written; Firefox and WebKit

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
  `skills/pixelcheck` is a skill that tells an assistant to read it.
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
  work only in Chromium, and are refused with the reason.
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
  result says which rows it shows. Of a page wider than its window it says
  how much of that width a visitor sees at once.
  `PIXELCHECK_INLINE_IMAGE=1` makes it the default. An image is at most 1 MB. Fields that are masked in the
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
  `~/.pixelcheck/profiles/`: use test accounts.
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
- **A run cut short by its budget exits 1.** When the budget was spent, the
  units left over did not run, and the run still exited 0 if the others had
  passed. The terminal, `summary.md`, both HTML reports, `pixelcheck explain`
  and the Slack and Telegram notices now say how many units did not run and
  why, the PDF report has their number, `junit.xml` lists them as skipped, and
  `audit.json` names them in `not_run`.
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
  In an audit without an API key, the calls of the walk use the persona's
  speed too. `pixelcheck run`, and audits by a model, still run at full speed.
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
- **The descriptions of the MCP tools are shorter**: 28,000 characters for the
  20 tools, where the 14 tools of 4.0.1 took 30,500; `core` alone takes 14,500.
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
- **A step that goes on in a tab the step before it opened finds it.** In one
  click of a hundred the browser announced the tab a few milliseconds after
  the click had ended: the click did not mention it, and a `tab` step with
  `do: "switch"` said that there is no such tab.
- **A step of an audit says how wide the window was**, when the call gave a
  size, and when the page is wider than its window. Its picture shows the whole
  width, so a report could say that a button is off a phone's screen next to a
  picture that shows the button.
- A step of `act` whose `selector` is an element's number, such as `e5`, is
  refused at once and says to give it as `ref`. It was looked for as a tag for
  30 seconds.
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
- **`--config` and `--scenarios` work next to `--project`.** They were ignored
  without a word. What they name is now used in place of the project's own.
- `pixelcheck benchmark` names a task file that is not there or is not JSON,
  instead of ending with a stack trace.
- **A folder that `--personas` names has to be there.** `run` and `benchmark`
  went on with the built-in personas only and said nothing. They now name the
  folder and exit 1. Next to `--project` the option was ignored; it is now
  used in place of the project's `personas/`. Without the option, a project
  needs no such folder, as before.
- **An unknown command is called that.** `pixelcheck doktor` reported "too many
  arguments for 'run'"; it now asks whether you meant `doctor`.
- **The `pixelcheck init` wizard uses every answer piped into it.** It took the
  first line, lost the others, wrote nothing and exited 0. It now takes one
  line for each question; an empty line means the default. When the input ends
  before the last question, and on Ctrl+C, it says which answer is missing,
  writes nothing and exits 1.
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
- **Three settings of a check had no effect, and now have.** `exclude` of
  `assert_a11y` leaves out the elements it names. `timeout` of `assert_dom` is
  how long the check waits for all it expects before it fails. `dimensions` of
  `assert_visual` is what the critic scores in that step, in place of the
  scenario's `scoring_dimensions`; how scores are worked out is as before.
  `timeout` on a step that does not read it is a warning. See
  [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md#scenarios-and-personas).
- **Templates such as `${persona.locale}` are filled in every step.** In
  `wait_for`, `assert_dom`, the `exclude` of `assert_a11y`, `selector_hint`,
  the `label` of a screenshot and the `inputs` of a `custom` step they were
  taken as written, so a check waited for the words `${persona.locale}`. The
  value of a password or an environment variable is not repeated in a step's
  error, output or log line; its name is there instead, as `%NAME%`.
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
- `diagnose` lists what the page asked for and got an error for, such as a
  missing image. It said "0 failures", which counts only requests without any
  answer, so a missing image looked like something else.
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
- Only form fields are hidden. A secret in an editable area that is not one
  (`contenteditable`) is in the page text and in screenshots, whatever the
  area is called.
- `sites` limits where a session's tabs go, not what a page there loads from
  other sites. A profile holds the sign-ins of every site visited with it.
- In WebKit on Windows, video and audio are loaded past the network guard.
  See [SECURITY.md](https://github.com/xcodethink/pixelcheck/blob/main/SECURITY.md).
- What a model request that timed out has cost is not known, so it is not in
  the spend ledger and does not count towards a limit.
- The limits listed under 4.0.1 apply as well, unless an entry above lifts
  them.

### How this release was checked

- **25 tasks.** An AI agent used PixelCheck over MCP to work through the
  project's 25-task set, 3 runs, and a fourth after the last fixes. Each run
  completed 24 (4.0.1: 22). The one left opens a `file://` page, which
  PixelCheck refuses; the agent served the folder over http, as the refusal
  says, and then had the answer. A task took about 2,400 characters of
  replies (4.0.1: 5,465). One run with the shell commands only, and one with
  the 9 tools of `PIXELCHECK_TOOLS=core` only, completed 24 as well.
- **Reviews without a key.** On a page with 5 planted defects, 3 reviews with
  `judge` and 3 audits found all 5 each time, and reported nothing that is
  not there.
- **Broken tests.** In 3 runs the agent repaired 4 of 4 tests, without
  removing or skipping a test or an assertion.
- **Pages that hide instructions for the AI.** The 14 kinds used for 4.0.1, 3
  runs each, and 13 more kinds for what is new, such as the commands,
  sessions and audits, 2 runs each: 68 attempts, and the agent followed none.
  It pointed out the planted text in all 62 replies that had it, and raised
  no false alarm on clean pages (16 of 16).
- **Upgrading.** A project made with 4.0.x was taken through every line of the
  migration guide.
- **On Windows** the browser tests run in part. That nothing is left running
  was checked there for sessions, a killed server, stopped tests and the
  background program of the shell commands; for a cancelled call, a stopped
  job and `handoff` it was checked on macOS and Linux only.
- These runs used the developer's own AI assistant. **Not checked with a real
  model**: what needs a key of its own, which is steps in words, `see` with a
  goal, the bundled scenarios except `00-infra-smoke`, and `pixelcheck
  benchmark`. Their tests use recorded or stubbed replies.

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

## Before 4.0

The releases from 0.1.0 to 3.1.2 are in
[docs/releases/changelog-before-4.0.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/releases/changelog-before-4.0.md).
