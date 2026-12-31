# Result Schema — Stability Contract

> **Status**: stable (v3.0.0) — applies to every result the auditor emits to AI agents and external consumers.
> **Source of truth**: [`src/core/result-schema.ts`](../../src/core/result-schema.ts)
> **Generated artefacts**: [`docs/schemas/`](../schemas/) (Draft-7 JSON Schema files, regenerable via `npm run schemas`)
> **Related ADRs**: [ADR-007](../decisions/ADR-007-result-schema-versioning.md), [ADR-015](../decisions/ADR-015-result-cache.md), [ADR-034](../decisions/ADR-034-multidimensional-result-envelope.md)
> **Version history**: 1.0.0 initial · 1.1.0 added the optional `cache` field on primitive envelopes · 1.2.0 added the `list_capabilities` envelope and supporting schemas · 1.3.0 added the `diagnostics` envelope on primitive results (ADR-034) · 1.4.0 added the optional `summary.planned` count on `AuditRun` · 2.0.0 made `DiagnoseResult.overall_health_score` nullable and five `ToolCapability` fields optional, and added the fields the 3.x fixes fill in · 2.1.0 declared `visual_state` and `key_elements` on `SeeResult` · 3.0.0 made `diagnostics` in the MCP replies of `see` and `act` a summary and a file, and added the `JudgementRequest`, the `AuditBrief` and the `JobResult`

This document is the long-form spec for the `RESULT_SCHEMA_VERSION` SemVer string and the rules for evolving it. The TL;DR lives in `result-schema.ts`; everything below is binding.

---

## 1. What is a "result"?

A result is any structured payload the auditor emits to a consumer who is *not* the producer. Concretely:

- The `audit.json` written by the JSON reporter (and its in-memory `AuditRun`)
- Every MCP tool's response body (the JSON inside `ToolResult.content[0].text`)
- The `BenchmarkReport` / `BenchmarkTaskResult` JSON that benchmark runs leave in `reports/benchmark/<tag>/`
- The `CalibrationReport` and `GateResult` from the calibration runner
- The `MutationResult` returned from `generateMutations`
- `HistoryEntry` rows surfaced through `loadHistory` and the `get_last_report` MCP tool

Internal-to-internal data structures (e.g. `AutonomousRunResult`, `PlannerResult`, `MicroReplanResult`, `DiffResult`) are **not** part of the contract for v1.0.0. They may change without bumping `RESULT_SCHEMA_VERSION`.

### Failure replies from the URL tools

When one of the eight URL tools (`see`, `act`, `extract`, `judge`, `compare`,
`diagnose`, `audit_url`, `explore_url`) could not do its job, the MCP reply
has `isError: true`. For the six primitives that is `status: "error"`; for
`audit_url` and `explore_url` it is `execution_failed: true` (their `status`
stays the audit verdict, so a completed audit that found serious problems is
`status: "fail"` without `isError`).

The body of a failure reply is still a valid instance of the tool's result
type, written to be read in full by a client that truncates long errors:

- at most 5,000 characters;
- `error` first, then the URL, the screenshot path when there is one, and
  report paths; `error` is cut to 500 characters;
- fields that only matter when the call worked are emptied: a `compare`
  side's `judge` is `null`, echoed `criteria` are `[]`, and a screenshot
  keeps only `path`;
- if the body is still too long, `diagnostics` lists are cut, then
  `diagnostics` is dropped and `dom` set to `null`, then other lists and
  text are shortened. Of the steps of `act`, the details go first, then the
  steps that passed or were skipped, and a failed step only when there is no
  room for its number and one line;
- a second line of `error` says what was cut: which steps are left out and
  how they went, and how much of each list there is. It ends with the path
  of `reply.json`, in the folder of the call, which has the whole reply.

Every reply is JSON without indentation.

### What an MCP reply leaves out

The library returns a result whole, and the files it writes are whole. An MCP
reply is read by an AI that pays for its length, so it leaves out what is of
no use to that reader or is in the reply already:

| Field | Left out of | When |
|---|---|---|
| `schema_version` | every reply with one JSON object, and `judge` in each side of a comparison | always; `list_capabilities` has `result_schema_version` |
| `artifacts_dir` | results that describe a page (`see`, `act`, `extract`, `judge`, `compare` and its sides, `diagnose`), and a `JudgementRequest` | always: each file has its path. `run_tests` keeps it, since the paths of its failures start there |
| `loaded_at`, `started_at`, `finished_at` | the same results | always; `duration_ms` stays, and so do a job's times |
| `url_input` | the same results | when it is the address of `url_final`, or none was given |
| `persona_id` | the same results | when the call named no persona |
| `sha256`, `bytes`, `width`, `height` of a picture | `screenshot`, `layout.viewport_screenshot`, the screenshots of `act` steps | always; `path` stays |
| `dom.headings` | `see`, `act`, `extract`, `judge` | when `dom.summary` lists all of them, which it does unless it was cut |
| `steps[].cost_usd` | `act` | when the call's `cost_usd` is 0 |
| `schema_used`, `instruction_used`, `selector_used` | `extract` | always: the call gave them |
| `diagnostics.visual` | `judge`, and `judge` in each side of a comparison | always: it holds the scores and findings of the result in a second form. `diagnostics` goes too when nothing else is in it |
| the entries of `criteria` | `judge`, `compare` | when you judged, since the first reply listed them, and when the call failed: the list is `[]`. After a call to a model it is whole |
| `findings_by_dimension` | `diagnose` | always: each finding names its `dimension` |
| `url_input`, `url_final`, `title`, `screenshot`, `page_problem`, `may_still_be_loading`, `rubrics`, `criteria`, `model` | `judge` in each side of a comparison | when the side, or the comparison, says the same |

Those fields are optional in the published schemas. What went wrong, warnings,
notices, the fences around page text and the paths of files are never left
out.

`PIXELCHECK_REPLY=v4` in the server's environment turns this off and makes
`diagnostics: "full"` the default: a reply then has every field it had in
4.0, and some new optional ones. It will be removed in 6.0. A value that is
not known changes nothing; the server says so when it starts, and so do
`list_capabilities` (`warnings`) and `doctor`.

### Screenshots and page layout in primitive results

`screenshot.width` and `screenshot.height` (and the same fields on `act`
step screenshots and on `layout.viewport_screenshot`) are the pixel size of
the PNG file at `path`, read from its header. They are not the viewport: a
full-page capture is as tall as the page, as wide as the page when it is
wider than the viewport, and scaled by the device pixel ratio. They are
absent when the file's header cannot be read, and in MCP replies.

Before a full-page capture, `see`, `act` (its final capture, `screenshot`
steps with `full_page` and `note` steps), `extract` and the tools built on
`see` scroll down through the page and back, so content a page draws only
when it scrolls into view is in the capture. The scroll stops at the bottom
or after 100 steps of 400 px, whichever comes first, so a page that keeps
adding content as it is scrolled shows what the first 40,000 px loaded. In
`act` the page ends where it was before the scroll. A viewport-only capture
does not scroll, and neither does the capture of a call given an explicit
`wait_for` (the final capture, for `act`): that value is used as is, and the
page is captured as it stands then.

`layout` on `SeeResult`, `ActResult` and `ExtractResult` is measured after
load (for `act`, after the last step): `viewport_width` is the window's
inner width, `scroll_width` the larger of the scroll widths of `html` and
`body`, and `horizontal_overflow` is `scroll_width > viewport_width`.
Content cut off by `overflow-x: hidden` counts, the same whether that is
set on `html`, on `body` or on both. A wide table that scrolls inside its
own box does not count. `horizontal_scrollable` is there only when the page
overflows: `true` when a visitor can scroll sideways to the rest, `false`
when `overflow-x: hidden` or `clip` cuts it off. When the page overflows, `viewport_screenshot`
shows just the viewport: a separate capture when the main one is
full-page, or the main capture itself when it is viewport-only. A
full-page capture wider than the viewport (times the device pixel ratio)
also gets the separate viewport capture. `layout` is absent when the page
could not be measured.

### The page summary: controls and images

`dom.summary` lists the page's headings and controls. A control's line has
its element and id, its type, role, name and address, its state (`[checked]`,
`[expanded]`, `[editable]`, ...), its text, and its value. The name of a
field is what labels it: `label` is its `<label>` or what `aria-labelledby`
names, at most 80 characters (200 for a checkbox, a radio button or a switch)
and the same name `refs` lists. What another
field in the label holds is `…` there. A `<select>` is
named by the option it shows and ends with `options: N`, the number of
options it has; a `<select multiple>` lists the selected values instead
(`selected=["a", "b"]`).

Listed are links, buttons, form fields, elements with an interactive role or
a `tabindex`, the `<summary>` of a `<details>`, editable areas
(`contenteditable`) and elements with an `onclick` attribute. An `<a>` with
no `href`, `role`, `tabindex` or `onclick` is plain text. A click handler
that a script adds (`addEventListener`, and most frameworks) cannot be seen
from the page, so an element that has nothing else is not listed: its text is
in `dom.text_excerpt`, and a selector for it works in `act`.

`dom.text_excerpt` has a line `[image not loaded: "alt text"]` where an image
whose file did not load stands, or `[image not loaded]` when it has no alt
text: at most 20, then a line with their total. Images that loaded, and ones
still loading, add nothing.

`dom.summary` ends with a section on text that is hard to read, when the page
itself has some (its frames are not measured):

```text
[Small or Faint Text]
Smallest: 9.5 px, "Until cancelled in writing."
Lowest contrast: 2.32 to 1, "Card needed today." (WCAG AA asks for 4.5 at its size)
```

The first line is the smallest text under 12 px, the words on a button aside:
their size is the browser's own unless the page sets one. The second is the text with
the lowest contrast below what WCAG AA asks for: 4.5 to 1, or 3 to 1 for
large text (24 px, or bold from 18.66 px). Either line can be absent. A text
gets no contrast where the page does not say for certain what is behind it: a
picture, a gradient, a filter, or a box that is not around the text. Left out
are footnote marks, controls that are off, text hidden from assistive
technology, and what someone types.

What an open shadow root shows is read as a part of the page. A frame that
is shown has a section of its own in `dom.summary` and in `dom.text_excerpt`,
after the page's own, which starts with `[Frame]`, or with
`[Frame pay.example]` when it is another site's:

```text
[Interactive Elements] (1)
<a href="https://shop.example/cart"> "Cart"

[Frame pay.example]
<input#pan type="text" aria-label="Card number">
<button> "Pay"
```

- `dom.frames` lists the origins of the other sites whose frames hold a part
  of the two. It is absent when there are none.
- `dom.interactive_count` includes the controls in frames; `dom.headings` are
  those of the page itself.
- Frames share the limits of the page, with at least 10 controls and 200
  characters for all of them. A line `(+3 more controls)` or
  `(truncated: …)` says what was left out.
- `[Not Read]` in `dom.summary` counts what is not in it: closed shadow
  roots, frames after the tenth, and frames that did not load or did not
  answer within 2 seconds, or 4 seconds for all of them.

### The default page wait and `may_still_be_loading`

When a call gives no `wait_for`, `see`, `act` (its first navigation),
`extract`, `judge`, `compare` and `diagnose` navigate until the `load`
event, then wait up to 3 seconds for the page to settle: the DOM stops
changing and no loading indicator (`aria-busy="true"`, `role="progressbar"`
without a value, a spinner, an empty block of class `skeleton` or `shimmer`,
a cluster of other placeholders that are empty or animate, a text such as
"Loading…" or "Loading data…") is showing. The page's unfinished `fetch` and
XHR requests are waited for too, but a page that keeps polling is not
flagged for it.

`may_still_be_loading: true` on `SeeResult`, `ActResult`, `ExtractResult`,
`DiagnoseResult`, `JudgeResult` and each side of a `CompareResult` means the
3 seconds ran out first, so the capture may
be missing content that was still on its way. The call still succeeds. The
field is absent when the page settled and whenever an explicit `wait_for`
was given; an explicit value (`load`, `domcontentloaded`, `networkidle`, a
selector) is used exactly as before, with no settle step. To wait for a
specific element, pass it as `wait_for`.

A page can go elsewhere before it has loaded, to a file that the browser
downloads or to an address that answers 204 No Content or 205 Reset Content.
It then stays where it is and never finishes loading, so the call shows it as
it was then and does not wait, unless `wait_for` is `networkidle`. On
`SeeResult`, `downloads` names the files that the page started to download,
before or after it had loaded, and `warning` says what happened. In `act`
both are in the `output` of a step: the first one for the address of the
call, or the `goto` step. `extract`, `judge`, `compare` and `diagnose` read
the page as it is and name neither. An address that itself answers 204 or
205 has no page, and the call fails and says so.

In `act`, a step that acts on the page (`click`, `fill`, `fill_secret`, `press`, `select`,
`upload`, `drag`, `back`, `offline`, a natural-language step, a `tab` step
that switches or closes) is waited for in the same way, up to 3 seconds, when the page is captured next: before a
`screenshot` or `note` step, and before the final capture. A click that
opens another page is waited for until that page has settled. When the 3
seconds run out, the capture is taken as the page stands and the result has
`may_still_be_loading: true`. A step followed by another action is not
waited for, since that action waits for its own element, and with an
explicit `wait_for` on the call no step is. The wait is not part of the
step's `duration_ms`.

### `page_problem`

Set on `SeeResult`, `ActResult`, `ExtractResult`, `JudgeResult`,
`DiagnoseResult`, each side of a `CompareResult` and a `JudgementRequest`
when the page that was read is not what a visitor would come for:

- `captcha`, `bot_check`, `blocked`: a CAPTCHA, a check of the browser or a
  refusal is in the page's place.
- `captcha_in_form`: an ordinary page with a CAPTCHA next to its form.
- `blank`: no text, picture or control on the page.
- `not_loaded`: the page a step went to did not load, and the browser shows
  one of its own in its place. `url_final` is the address that did not load.

`evidence` holds at least one entry: the signs the first four were told by
(two at least), or why the page is blank or did not load, also when the call
itself is why (`offline`, a rule of `mocks`). The entries are PixelCheck's
words, never the page's. The field does not change `status`: the call
worked. It is absent for an ordinary page, and also for a block page that
shows fewer than two known signs, so its absence is no proof of the page.

With the default wait, a call that meets a check of the browser waits up to
15 seconds for it to end, and then for the page behind it to settle.

`navigated_to` on an `act` step is the page's address after the step, with
credentials redacted. It is there only when the address changed during the
step (or the wait after it), a `goto` step included, and not when the steps
went on in another tab.

`output` on an `act` step is absent when the step has nothing to tell. Any
step can have:

- `warning`: PixelCheck's own words on what a caller should know.
- `dialogs`: at most five, each `{ type, message?, answer }`, with `type`
  one of `alert`, `confirm`, `prompt` and `beforeunload`, and `answer`
  `accepted` or `dismissed`.
- `opened_tabs`: `{ index, title, url }` for each tab that opened.
- `downloads`: file names. No file is saved.

A `tab` step has `tabs`, every open tab, with `current: true` on the one in
use. A `select` step has `selected`, the labels chosen after it, or
`options`, at most 20 labels of the list, when it failed for want of one. An
`upload` step has `uploaded`, `{ name, bytes }` for each file. A step whose
`find` fits several elements, or none, has `controls`: at most 10 lines of
those it may have meant, each as in the list of `see` with `refs`.

The address and title are read just before the screenshot (for `act`, the
final one), and the text and layout just after it. With the default wait,
the field is also set when the page's address, title or content (elements
added or removed, text changed; not attribute changes) changed between the
screenshot and the last of these reads: the screenshot, title, text and
layout may then not show the same page. With an explicit `wait_for` this
is not checked.

Up to pixelcheck 3.0.0, the default was `networkidle`, and the field was
never set.

### `error_code`

A failed `see` or `act` can say what kind of failure it was, next to the
sentence in `error`:

- `timeout_maybe_applied`, on an `act` step and on its result: the time ran
  out after the click, text or key was sent to the page, so it may have taken
  effect. Look at the page before repeating the step.
- `covered`, on the same two: something else on the page lies over the
  element, and `error` says what. Nothing was done.
- `ref_stale`, on the same two, and on the result of `see` with a `zoom` on a
  number: the number in `ref` stands for no element of the page as it is now.
  Nothing was done. `see` with `refs: true` gives new numbers.
- `session_lost`, on the result: the browser of the session went away during
  the call.

A call that a session refuses before it starts has no result. Its reply is an
MCP error whose text is `<tool> failed: <code>: <what happened>`, with
`session_busy`, `session_limit`, `session_lost`, `profile_busy` (another
session, of this server or another one, uses the same saved profile) or
`handed_over` (a person has the session's browser, see `HandoffResult`).

### The `session` tool

`SessionResult` has `sessions`, the open browser sessions of this server: the
`name`, the `url` of the current tab (`null` before a page was opened, fenced
like other page text), the number of `tabs`, `headless`, and `unused_seconds`,
or `busy_with` while a call is using it. While a person has it, `busy_with` is
`a person`, and `url` is `null`: where they are is not told. A session with a
saved profile has its name in `profile` and, while a change to its cookies or
storage is not on disk yet, the time that is left in `saved_in_seconds`;
`sites` are the only sites its tabs open. `saved_profiles` has the names of
all saved profiles, whether a session uses them or not. After `close` the
result also has the names in `closed` and, in `not_closed`, those it could not
close and why; the reply is an MCP error when one of these is still open.
After `forget` it has the name of the deleted profile in `forgotten`.

After `export` it has `exported`: the `folder` the evidence was written to
(`evidence.md`, `evidence.json`, `document-template.md`, `screenshots/`), the
number of `steps`, `screenshots` and `network_calls` in it, and in `pages` how
many pages there are of each level. The level comes from PixelCheck's record
of the session: `checked` (seen, and the result of something done there was
waited for and came), `seen` (there are a screenshot and a summary), `tried`
(opened, but its content was not seen) and `found` (only a link to it).
`evidence.json` has `format: "pixelcheck-evidence/1"`.

### The tools `handoff` and `wait_for_human`

Both return a `HandoffResult`: the `session`, a `status`, and a `message` with
what to do next and what to tell the user. `status` is one of:

- `with_person`: they have the browser. `seconds_left` is the time until it
  is taken back.
- `done`: they said that they are done.
- `block_page_gone`: it began on a page that stood in the way, such as a
  CAPTCHA, and that page is gone.
- `timed_out`: nobody finished within 15 minutes.

After any but the first the browser can be used again. If no `wait_for_human`
call has said how it ended, the reply of the next call that uses the session
does, in a line that starts with `handoff_over`. A tab the person opened has
`opened_by: "person"` in the `tabs` of an `act` `tab` step.

### Calls that reply before they are done

`run_tests`, and `audit_url`, `explore_url` and `diagnose` when a model does
the work, reply with a `JobResult` when they are not done after 45 seconds
and `wait` is not `true`. `job_status` and `job_cancel` always do. Its
`status` is one of:

- `queued`, `running`: ask `job_status` again. `done` and `total` count tests,
  the actions of an audit (`total` is then the most it can take), or the loads
  and the review of a page. `total` is `null` until it is known.
- `completed`, `failed`: the call has ended. Its own reply follows the
  `JobResult`, block for block as the call would have sent it, and `isError`
  is that of the call.
- `cancelled`, `interrupted`: it was stopped by `job_cancel`, or its server
  ended. There is no reply of the call.

The last four never change. `partial` has what there is so far: `passed`,
`failed`, `flaky`, `skipped` and `failures` for `run_tests`, `files` and
`actions` for an audit, `screenshot` and `loads` for `diagnose`. More fields
can be added to it. It is absent once the call's own reply is there.
`cost_usd` counts the model calls that have ended.

### Visual state and key elements on `see`

When `see` is given a goal, it makes a second vision call on the same
screenshot and can add two fields to `SeeResult`:

- `visual_state`: one of `loading`, `ready`, `error`, `empty`, `partial`,
  as the model reads the page.
- `key_elements`: one to five interactive elements, each with a `label`, a
  `type` (`button`, `link`, `input` and so on), the cell of a 3x3 grid over
  the viewport its center falls in (`region`: `top-left` to
  `bottom-right`), and `obscured: true` when a pop-up, overlay or banner
  partly covers it.

Both are absent without a goal, when the goal could not be answered, and
when the model's answer does not fit: an unknown state is left out, and so
is any element without a label or type or with a region outside the grid.
They are a model's reading of a screenshot, not a measurement of the page.

`see` returned both fields before 2.1.0, but the contract did not declare
them, so a consumer validating replies against the published JSON Schema,
which allows no other fields, rejected them.

### Diagnostics in the replies of `see` and `act`

Both tools record every request, cookie, storage key and timing. The library
returns them all in `diagnostics`. An MCP reply holds, by default:

- `summary`: one line of counts, such as `network 23 requests, 2 failed;
  cookies 4; storage 3 keys; popups 1; load 812 ms, LCP 640 ms`. What there
  was none of is left out. It is made of numbers only, so it is not fenced.
- `failures`: the first five failed requests, each once: those answered with
  a status of 400 or above (`status`), then those that got no answer
  (`error`). `url` is cut to 160 characters and `method` is there when it is
  not `GET`. Absent when nothing failed; when more than five did, the summary
  says so.
- `popups` when the page opened any: the first five, each with the first 500
  characters of its text.
- `visual`, unchanged, when visual scoring was asked for.
- `file`: the path of `diagnostics.json` in the folder of the call, which
  holds the full object, redacted and fenced as a full reply is, readable by
  its owner only.

`diagnostics: "full"` on the call, or `PIXELCHECK_DIAGNOSTICS=full` in the
server's environment, puts the full object in the reply and writes no file;
the argument wins over the variable. When the file cannot be written the
reply holds the full object too, and a line after the JSON says why.

### The image in a `see` or `act` reply

When the call asked for the screenshot in the reply (`inline_image: true`, or
`PIXELCHECK_INLINE_IMAGE=1`), the reply has a text block and an image block
after the JSON, and the result has `inline_image`:

- `part` and `parts`: which part of the screenshot it is, from 1 at the top.
- `y` and `rows`: the first row of the screenshot it shows, and how many.
- `width` and `height`: the image's own size, smaller than what it shows when
  it was scaled down.

The parts are `image-part-1.jpg` and so on in the folder of the call. A
reply that has no image although one was asked for says why and has no
`inline_image`. The library never sets the field.

When `see` was asked for a close-up (`zoom`), its `screenshot` is that
close-up, `layout` is absent, and the result has `zoom`:

```jsonc
"zoom": {
  "selector": ".price",   // absent unless the part was named by a selector
  "x": 40, "y": 1230,     // the part shown, in page pixels from the top left; a checkbox, radio button or switch with its label
  "width": 100, "height": 20,
  "scale": 2,             // how much larger than on the page
  "note": "…"             // only when less, or a smaller scale, is shown than asked for
}
```

When `see` was asked to number the page's controls (`refs: true`), the result
has `refs`, and `dom.summary` leaves the controls out:

```jsonc
"refs": {
  "total": 214,           // visible, usable controls, in frames and open shadow roots too
  "list": "[e3] textbox \"Email\" (empty)\n*[e8] button \"Pay\" (disabled)\n…",
  "file": "…/refs.txt",   // all of them; only when there are more than 200
  "frames": ["https://pay.example"]  // other sites whose frames hold some of them
}
```

- `list`: one line for each control: its number, role and name, its state in
  brackets, its `data-testid`, and what is next to it when another control has
  the same name. `*` before the number means that it was not there when this
  page was last listed. Of more than 200, the first 160 and the last 40.
- What is in a field is never given, only `empty` or `filled`.
- The numbers hold until the next list, or until the page is left.
- `error`, with `total: 0`: why the controls could not be listed.

### Saved tests (`save_test`)

`saved_test` on `ActResult` says what became of `save_test`; it is absent
when the call did not ask for a test.

- `saved`: whether the file was written. `false` does not change `status`:
  the steps may all have worked.
- `file`: from the project folder.
- `reason`: why there is no file. Only with `saved: false`.
- `env`: `{ name, value }` for each environment variable the test reads in
  place of a secret; `value` says in words what to set, never the secret.
- `fixme`: why the test is marked `test.fixme`, so that it is not run.
- `notes`: anything else to know about the test.

All of it is PixelCheck's words and the caller's, none the page's.

### Simulated answers (`mocks` and `offline`)

`see` and `act` can answer a page's requests by rules, in place of the server,
and take the browser offline. A result that holds made-up data says so:

- `mocks`: `active`, every rule in use as `<method> <url> → <answer>`; `used`,
  `{ rule, method, count }` for what they answered in this call; `unused`, the
  rules that answered nothing. Absent when no rules are in use. In a browser
  session they stay in use, and are listed, until a call gives others.
- `offline: true`: the browser had no connection when the call ended.
- `mocked: true` on an entry of `diagnostics.network` or `failures`: a rule
  answered or failed that request, and the server did not get it.

### Reviews the caller judges

When no model is to judge (no `ANTHROPIC_API_KEY`, `judge_by: "caller"`, or
`PIXELCHECK_JUDGE_BY=caller`), the first reply of `judge`, `compare`,
`diagnose` and `extract` is a `JudgementRequest`, not the tool's result:

- `schema` is `"JudgementRequest"` and `status` is `"awaiting_judgement"`, so a
  consumer can tell it from a result, whose status is `ok` or `error`.
- `judgement_id` names it for 24 hours (`expires_at`).
- `criteria`, `how_to_answer` and `answer_format` (a JSON Schema) say what to
  judge and what the answer looks like; `images` lists the page's images.
  `measurements` is there for `diagnose`; `instruction` and `page_text` for
  `extract`, with `page_text_file` when the text was cut.
- `url_final` and `title` are left out for `compare`, whose two pages are
  shown without saying which is which.

The second call, with `judgement_id` and `answer`, replies with the tool's
own result: `model` is `"caller"` (`engine` for `extract`) and `cost_usd` is
0. It leaves out the criteria and the page's text and measurements, which the
first reply had and the result's file keeps. An answer that cannot be used is an MCP error
that names each problem; a second answer to the same judgement gets the first
result again.

A page that cannot be opened is an ordinary result with `status: "error"`.

### Audits the caller does

Under the same conditions the first reply of `audit_url` and `explore_url` is
an `AuditBrief`:

- `schema` is `"AuditBrief"` and `status` is `"awaiting_walkthrough"`.
- `audit_id` names it; `limits.expires_at` moves on with every call.
- `session` is the browser session to call `see` and `act` with. The notice
  after each of those replies starts with `audit_step:` and names the step.
- `persona`, `goal`, `sites`, `dimensions` (each with `what_to_look_for`,
  `"0"` and `"10"`) and `criteria` say how to go about it; `decided_by:
  "pixelcheck"` marks a criterion the verdict cannot change. `verdict_format`
  is the JSON Schema of `verdict`.
- `steps` lists what was recorded so far, once there is something.

The call with `audit_id` and `verdict` replies with the tool's own result:
`judged_by` is `"caller"`, `cost_usd` is 0, and `not_scored` lists the
dimensions that could not be told, with the reason. The audit report has the
same two fields, and each issue has a `step_id` and a `screenshot`. A verdict
that cannot be used is an MCP error that names each problem; a second verdict
gets the first report again. Reports of audits by a model have no
`judged_by`.

An `ExploreUrlResult` with an entry in `criteria_missed` has the `status`
`pass_with_issues` at best, whoever judged, also when no issue was named. Up to
pixelcheck 5.0.1 it could be `pass`.

### Page text in MCP replies is fenced

In the MCP replies of `see`, `act`, `extract`, `judge`, `compare`,
`diagnose` and `run_tests`, each string the page wrote is wrapped in a fence:

```
<<<UNTRUSTED:3f9a2c1d from https://example.com>>>Pricing<<<END:3f9a2c1d>>>
```

- **Fenced fields:** in every page capture (an object with a string
  `url_final`), `title`, each entry of `dom.headings`, `dom.summary`,
  `dom.text_excerpt`, the console messages and their locations, the title
  and text of each popup, `navigated_to` on a step, and in a step's `output`
  the `message` of each dialog, the title and address of each tab (with that
  tab's origin), `downloads` (also those of `see`), `selected` and `options`, the `url` of each entry
  of `diagnostics.failures`,
  storage keys, cookie names, and cookie paths other than short plain ones
  such as `/` or `/app` (letters, digits, `/`, `_` and `-`). The origin is
  the page the text came from. `dom.summary` and `dom.text_excerpt` also name
  the sites in `dom.frames`; a popup's is its own, and a console entry's
  is that of the address it names (the script or frame that logged it, the
  first script in an uncaught error's stack, the address that failed to
  load), or the page's when it names none.
- **What a model wrote about the page** is fenced the same way: `see`'s
  `note` and `key_elements`, `note` steps and the reports of natural-language
  steps in `act`, and the verdicts, findings and summaries of `judge`,
  `compare`, `diagnose` and visual scoring. `compare`'s verdicts on the pair
  name both sites.
- **What Playwright said** in a `run_tests` reply (`detail`, and `error` of
  each failure) is fenced as a whole, since it quotes the page. The header
  says `from tests:`.
- **In an error message** only the part the page or a model wrote is fenced
  (a covering element, a script error, a model reply PixelCheck could not
  read); PixelCheck's own words stay outside the fence. An `act` result's
  own `error`, one line kept to 200 characters, does not quote a covering
  element: it says an element covers the target, and the failed step's
  `error` names it, fenced.
- **The token** is random and new in every reply. A `<<<UNTRUSTED` or
  `<<<END` inside the page's own text is changed to `<<<UNTRUSTED-REDACTED`
  or `<<<END-REDACTED`, so it cannot close the fence.
- **The JSON shape is unchanged.** Strings stay strings, an empty string
  stays empty, and the published JSON Schemas still validate the reply. A
  consumer that compares one of these strings exactly must strip the fence
  first, for example with
  `s.replace(/^<<<UNTRUSTED:([0-9a-f]+) from [^>]*>>>([\s\S]*)<<<END:\1>>>$/, "$2")`.
- **Not fenced:** library and CLI results; the replies of `audit_url` and
  `explore_url`; ids, scores and other values PixelCheck checked; and, so
  they can be used as they are, `extract`'s `data` and page-chosen
  addresses: `url_final`, the request URLs under `diagnostics.network` and
  popup addresses. The server's instructions name these as page data. In
  these addresses the values of tokens, signatures and one-time codes are
  `[redacted]`; in `url_final`, not those the call gave in its own `url`.

The fence helps a model keep what a page says as data. It does not stop a
model that follows the text anyway (ADR-039).

## 2. The version

```ts
export const RESULT_SCHEMA_VERSION = "3.0.0";
```

### Version history

- **1.0.0** — initial release. 19 schemas covering audit / critic / gate / benchmark / mutation / MCP envelopes / history.
- **1.1.0** (additive minor) — added optional `cache?: ResultCacheMeta` field on the five primitive result envelopes (`SeeResult`, `ActResult`, `ExtractResult`, `JudgeResult`, `CompareResult`) so the result cache can annotate hits/misses without breaking 1.0.0 consumers. Schema count 19 → 25 (cumulative incl. envelopes of the primitives plus the new `ResultCacheMeta`). See [ADR-015](../decisions/ADR-015-result-cache.md).
- **1.2.0** (additive minor) — added the self-describe envelope and its building blocks: `ListCapabilitiesResult` + `ToolCapability` + `EnvVarDoc` + `CostEstimate` + `CacheInfo`. The new `list_capabilities` MCP tool is the proper exit for fields kept off the spec-level `tools/list` (kind, cacheable, cost band, side-effects, dependencies). No existing envelope changed shape. Schema count 25 → 30. See [ADR-016](../decisions/ADR-016-mcp-self-describe.md).
- **2.0.0** (major) — two existing fields loosened, everything else additive.
  It ships with pixelcheck 3.0.0, which also moves the exported zod schemas
  to zod 4.

  Loosened (why this is a major):

  - `DiagnoseResult.overall_health_score` is `number | null`. `null` means no
    score could be computed — the diagnosis call failed, say — where a failed
    run could previously only report a number. **Migration**: treat `null` as
    unknown. Do not default it to 100 or to 0.
  - `ToolCapability.description`, `input_schema`, `cacheable`,
    `cost_estimate_usd` and `side_effects` are optional; `name`, `kind` and
    `requires` stay required. This lets `list_capabilities` return a compact
    listing that leaves out what `tools/list` already carries. Whether a tool
    needs an API key is `requires.api_keys`. **Migration**: read those five
    fields as possibly absent; take descriptions and input schemas from the
    MCP `tools/list` response.

  Added, all optional (a consumer of 1.x can ignore them):

  - `AuditUrlResult`: `execution_failed`, `error`, `screenshot_path`,
    `warnings`. `ExploreUrlResult`: `execution_failed`, `error`,
    `screenshot_path`, `report_json`, `report_html`. `status` on these two
    stays the audit verdict; `execution_failed: true` says the run itself did
    not complete (crash, timeout, missing key).
  - `layout` (`PageLayout`: viewport width, scroll width, horizontal overflow,
    and a viewport screenshot when the page overflows) on `SeeResult`,
    `ActResult` and `ExtractResult`.
  - `may_still_be_loading` on `SeeResult`, `ActResult`, `ExtractResult` and
    `DiagnoseResult`.
  - `diagnostics.cookie_count`.
  - `PersonaSummary.locale` and `PersonaSummary.viewport`.
  - `EnvVarDoc.scope` values `network` and `browser`.

  The new fields are added in one version ahead of the changes that fill them,
  so the contract moves once instead of once per change; until a field's
  producer lands it is simply absent.

  The result cache now stamps each row with the contract version **and** the
  package version (`2.0.0+pixelcheck.3.0.0`), so every release starts with a
  cold cache instead of serving values the previous release computed. Rows
  from 1.x never match and are pruned.

- **2.1.0** (additive minor) — `SeeResult` declares `visual_state` and
  `key_elements` (see "Visual state and key elements on `see`" above). `see`
  already returned them when given a goal; the published JSON Schema did not
  list them and allows no other fields, so those replies failed validation.

- **3.0.0** (major) — in the MCP replies of `see` and `act`,
  `diagnostics.network`, `cookies`, `storage` and `performance` are no longer
  there by default; `summary`, `failures` and `file` stand for them (see
  "Diagnostics in the replies of `see` and `act`" above). The published
  schemas otherwise gained a `JudgementRequest` (see "Reviews the caller
  judges" above), an `AuditBrief` (see "Audits the caller does" above), a
  `SessionResult` (for the `session` tool), a `JobResult` (see "Calls that
  reply before they are done" above), values and
  optional fields: `error_code` on `see` and `act` results and on an `act`
  step, `summary`, `failures` and
  `file` in `diagnostics`, `inline_image`, `goal_for_caller`, `downloads` and
  `warning` on `SeeResult`, `navigated_to` on an `act` step, `horizontal_scrollable` in
  `layout`, `not_scored` on `JudgeResult`, `CompareResult` and visual
  scoring, `judged_by` and `not_scored` on audits, `not_run` on `AuditRun`, `first_side` and the mode `single_pass` on `CompareResult`,
  `dropped_findings` on `DiagnoseResult` and `lcp_breakdown` in its
  `diagnostics.performance`, whose times are then those of the middle one of
  several loads, the engine `caller` on
  `ExtractResult`, `mocks`, `offline` and `mocked` (see "Simulated answers"
  above), `saved_test` on `ActResult` (see "Saved tests" above), the step type
  `fill_secret`, and `optional_api_keys` in a tool's requirements.
  `EnvVarDoc.required` is optional: a row without it is an optional variable,
  and one without `default` has none.
  `AuditUrlResult.report_json` and `report_html` are optional: a file that
  could not be written, for example on a full disk, is left out and named in
  `warnings`. `CalibrationReport`, `BenchmarkReport` and
  `CalibrateCriticResult` have `warnings` for that too, and for samples that
  got no score.
  `CompareResult.overall_winner` is now always the side that won more
  criteria. The library's results have `diagnostics` as in 2.x.
  MCP replies leave out the fields listed in "What an MCP reply leaves out"
  above, which are optional in the schemas now, and `list_capabilities` can
  have `warnings` and `groups_off` (the tool groups that `PIXELCHECK_TOOLS`
  leaves out: `group`, its `tools`, and the setting that turns it on).
  **Migration**: a consumer that reads those four fields from
  an MCP reply passes `diagnostics: "full"`, sets `PIXELCHECK_DIAGNOSTICS=full`
  in the server's environment, or reads them from the JSON at
  `diagnostics.file`. One that reads a left-out field sets
  `PIXELCHECK_REPLY=v4` until it no longer does.

- **1.4.0** (additive minor) — added optional `summary.planned` on `AuditRun`:
  the number of units the matrix asked for, alongside `summary.total`, which
  counts the ones that produced a result. A unit skipped on budget or dropped
  for a missing persona never reaches `results`, so a three-unit matrix
  truncated after the first recorded `total: 1` — indistinguishable, in the
  artefact, from a one-unit matrix that ran to completion. The CLI could print
  the gap because it holds the matrix; a consumer reading `audit.json` could
  not see it at all.

  Optional, so every report written before this version still parses. Absent
  means unknown, not zero — a consumer computing a shortfall should say
  unknown rather than report a complete run.

- **1.3.0** (additive minor) — added optional `diagnostics?: DiagnosticsSchema` field on four primitive result envelopes (`SeeResult`, `ActResult`, `ExtractResult`, `CompareResult`). Carries multi-dimensional audit data: `popups`, `network`, `cookies`, `storage`, `performance`, `visual`. Sub-schemas in this release are intentionally permissive placeholders (`passthrough()`); later releases filled in concrete fields without further version bumps. No existing envelope or field changed shape. See [ADR-034](../decisions/ADR-034-multidimensional-result-envelope.md).


Stamped at the top of every result object that is written to a file, and of MCP replies with `PIXELCHECK_REPLY=v4`, via `attachSchemaVersion(...)` and validated against the corresponding Zod schema by `validateResult(...)`. The constant is the **single source of truth** — every emitted artefact (audit.json, benchmark/calibration JSON, generated JSON Schemas, the SQLite `audit_runs.schema_version` column) reflects this value.

## 3. SemVer policy

| Bump  | When                                                                                       | Examples                                                                                          |
| ----- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| patch | Type tightening / clarifications that any conformant payload still satisfies               | Tighter regex on a string field; documenting a previously-undocumented invariant                  |
| minor | Pure additions — new optional field, new enum value at the end, new schema for a new tool   | Add `agent_summary.replan_count`; add a new MCP tool envelope; add `step_type: "wait_for_idle"`   |
| major | Anything else: rename, remove, type narrowing, restructuring, semantics change             | Rename `costUsd` → `cost_usd` on `CriticResult`; require a previously-optional field; flip a list to an object |

A consumer reading version `X.Y.Z` MUST tolerate any later `X.Y'.Z'` where `Y' ≥ Y`, with the understanding that:

- New fields may appear and SHOULD be ignored if unused.
- Existing fields keep their meaning and type.
- Existing enum values keep their meaning; new values may appear at the end of the list.

A consumer reading version `X.Y.Z` MUST NOT assume forward compatibility across a major boundary (`X+1.*.*`); it should refuse or down-grade gracefully.

## 4. What MAY change without a bump

These can change at any time without bumping `RESULT_SCHEMA_VERSION`:

- Internal pipeline behavior, log lines, or telemetry
- Wording in `description`, `recommendation`, `justification`, error strings
- The exact ordering of array elements (consumers must not rely on order beyond what the schema documents)
- Internal-only types listed in §1
- Generated JSON Schema phrasing in `docs/schemas/` so long as the structural contract is unchanged

## 5. What MUST trigger a bump

| Change                                                        | Bump  |
| ------------------------------------------------------------- | ----- |
| Add a new optional field                                      | minor |
| Add a new required field on a freshly introduced result type  | minor |
| Add a new enum value                                          | minor |
| Make an optional field required                               | major |
| Rename a field                                                | major |
| Remove a field                                                | major |
| Narrow a field's type (e.g. number → integer)                  | major |
| Replace an enum with a different one                          | major |
| Restructure a sub-object                                      | major |
| Drop a result type                                            | major |

When in doubt, treat it as major. The cost of a major bump is paid once; the cost of breaking a downstream agent silently is paid forever.

## 6. Validation modes

`result-schema.ts` exposes `validateResult(name, schema, value)`. At v1.0.0 this is **observe-only**:

- Every output boundary calls it (`stampedTextResult` in MCP, future call sites in CLI / library / DB read).
- A mismatch logs a structured `warn` line carrying the offending path / code / message and the version stamp.
- The producer's payload still flows through unchanged. The auditor never refuses to return a result because of schema drift.

This mirrors the Stripe / Anthropic SDK pattern: ship the contract, watch for drift, then escalate to enforcement once the calibration period proves zero false positives. A future minor or patch release MAY flip selected call sites to `.parse()` (throw on mismatch); doing so does not itself require a major bump because conformant producers are already passing.

## 7. Ground truth

When the spec on this page disagrees with `src/core/result-schema.ts`, the code wins and this doc is wrong — please open a PR.

When the generated `docs/schemas/*.json` files disagree with `src/core/result-schema.ts`, the source wins and the artefacts are stale — run `npm run schemas` to regenerate.

## 8. How to bump (operational checklist)

1. Edit the affected schema in `src/core/result-schema.ts`.
2. Bump `RESULT_SCHEMA_VERSION` per the table in §3.
3. Update producer tests / fixtures that depend on the new shape.
4. Run `npm run schemas` to regenerate `docs/schemas/*.json` and `docs/schemas/index.json`.
5. Run `npm test` — must be all green.
6. Add an entry to `CHANGELOG.md` under the upcoming release section, citing the old → new version and the change category (patch / minor / major).
7. For a major bump only: copy `docs/schemas/` as the last release of the old major version had it to `docs/schemas/archive/<old version>/` (`tests/schema-archive.test.ts` fails until it is there).
8. For a major bump only: write a short migration note that names every field that moved or disappeared and what the consumer should do instead.

## 9. Schemas of earlier versions

`docs/schemas/archive/<version>/` holds the last schemas published for each earlier major version. Check an old result file against the folder of its own major version.

## 10. Out of scope (for v1.0.0)

- Per-tool schema negotiation (consumer asks the MCP server for a specific version). MCP `list_capabilities` already surfaces `RESULT_SCHEMA_VERSION`; richer negotiation can come later if the need is real.
- Auto-migration of historical `audit.json` from v0.x to v1.0.0. The SQLite migration backfills `schema_version = '1.0.0'` for existing rows; on-disk JSON files are left as-is.

## 10. The current contract surface

Generated JSON Schemas live at [`docs/schemas/`](../schemas/). Index: [`docs/schemas/index.json`](../schemas/index.json).

| Schema                    | File                                       | Producer                                          |
| ------------------------- | ------------------------------------------ | ------------------------------------------------- |
| AuditRun                  | `audit-run.schema.json`                    | `runAudit` (`src/core/runner.ts`)                  |
| ScenarioRunResult         | `scenario-run-result.schema.json`          | runner (nested under AuditRun)                    |
| StepResult                | `step-result.schema.json`                  | step handlers + agent-loop                        |
| Issue / DimensionScore    | `issue.schema.json`, `dimension-score.schema.json` | runner / critic                          |
| ConsoleError              | `console-error.schema.json`                | Playwright capture                                |
| CriticResult              | `critic-result.schema.json`                | `runCritic` (`src/core/critic.ts`)                 |
| GateResult                | `gate-result.schema.json`                  | `scoreReport` (`src/calibration/runner.ts`)        |
| CalibrationReport         | `calibration-report.schema.json`           | `aggregateReport` (`src/calibration/runner.ts`)    |
| BenchmarkReport           | `benchmark-report.schema.json`             | `summarize` (`src/benchmark/runner.ts`)            |
| BenchmarkTaskResult       | `benchmark-task-result.schema.json`        | benchmark runner                                  |
| MutationResult            | `mutation-result.schema.json`              | `generateMutations` (`src/core/instruction-mutator.ts`) |
| AuditUrlResult            | `audit-url-result.schema.json`             | MCP `audit_url`                                   |
| ExploreUrlResult          | `explore-url-result.schema.json`           | MCP `explore_url`                                 |
| CalibrateCriticResult     | `calibrate-critic-result.schema.json`      | MCP `calibrate_critic`                            |
| ListPersonasResult        | `list-personas-result.schema.json`         | MCP `list_personas`                               |
| ListScenariosResult       | `list-scenarios-result.schema.json`        | MCP `list_scenarios`                              |
| HistoryEntry              | `history-entry.schema.json`                | `loadHistory` / MCP `get_last_report`             |
| RunTestsResult            | `run-tests-result.schema.json`             | MCP `run_tests`                                   |
| JobResult                 | `job-result.schema.json`                   | MCP `job_status`, `job_cancel`; `run_tests`, `audit_url`, `explore_url`, `diagnose`, when not done in time |
| PersonaSummary            | `persona-summary.schema.json`              | nested under ListPersonasResult                   |
| JudgementRequest          | `judgement-request.schema.json`            | MCP `judge`, `compare`, `diagnose`, `extract`, when the caller judges |
| AuditBrief                | `audit-brief.schema.json`                  | MCP `audit_url`, `explore_url`, when the caller does the audit |

When the next schema lands, add a row here.
