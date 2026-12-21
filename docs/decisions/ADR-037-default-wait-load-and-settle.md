# ADR-037 — Default page wait: `load`, then a bounded settle step

- Status: Accepted
- Date: 2026-12-09
- Task: default-wait-load
- Amends: [ADR-011](ADR-011-see-primitive.md) (the `waitFor` default)

## Context

Since ADR-011, a call without `wait_for` navigated with Playwright's
`networkidle`: no network request for 500 ms. Two kinds of page broke it.

1. **Pages that never go quiet.** News sites, live dashboards and pages with
   polling or beacons send a request every few hundred milliseconds. On a
   news site with live polling, the default call timed out after 30 seconds
   and returned nothing; the same call with `wait_for: "load"` succeeded in
   about 2 seconds. Playwright's own API documentation marks `networkidle`
   as discouraged for this reason.
2. **Pages that render after load.** A client-rendered page that builds its
   content from a timer or a late script shows a placeholder at the moment
   the network goes quiet. The capture showed "Loading…", and nothing told
   the caller that the page was not finished.

The result contract (2.0.0) already defines `may_still_be_loading` on
`SeeResult`, `ActResult`, `ExtractResult` and `DiagnoseResult`, but nothing
set it.

## Decision

1. **Default: `load`, then settle for up to 3 seconds.** When no `wait_for`
   is given, `see`, `act` (first navigation), `extract`, and through `see`
   also `judge`, `compare` and `diagnose`, navigate with `waitUntil: "load"`
   and then call `waitForPageStable` (the existing stability gate used by
   the agent loop) with a total budget of 3,000 ms: up to 1,000 ms for the
   network to go quiet, up to 1,000 ms for the DOM to stop changing (300 ms
   without mutations), and up to 1,000 ms for loading indicators
   (`aria-busy="true"`, `role="progressbar"`, spinners, clusters of
   skeleton placeholders) to clear. The step never fails the call.
2. **Flag what was not settled.** `may_still_be_loading: true` is set when,
   at the end of the budget, the DOM was still changing or a loading
   indicator was still showing. Network traffic alone does not set it: a
   page that keeps polling usually has complete content. The field is
   absent otherwise.
3. **An explicit `wait_for` is unchanged.** `load`, `domcontentloaded`,
   `networkidle` and a selector behave exactly as before, with no settle
   step and no flag. `wait_for: "networkidle"` restores the old default.
4. **Cache keys separate the two.** The default is keyed as `load+settle`,
   so it never shares a cached result with an explicit `load`.
5. **`act` `goto` steps keep their default, `load`.** Their description said
   `networkidle`, which was never true; it now says `load`.

## Alternatives rejected

- **Keep `networkidle`.** It makes a common class of site fail outright,
  and the failure looks like a broken site.
- **Plain `load`.** Fixes the timeouts but captures every late-rendering
  page as a placeholder, silently.
- **`networkidle` with a shorter timeout, falling back to `load`.** Spends
  the whole timeout on every polling page before doing what `load` would
  have done at once, and still says nothing about placeholders.
- **Flag pages whose network never went quiet.** Every page with polling,
  analytics beacons or a chat widget would be flagged although its content
  is complete; a flag that is almost always on is ignored.
- **A longer budget.** Most late content arrives within a second or two of
  load. A caller who needs to wait for something specific can name it with
  a selector in `wait_for`, which waits as long as `timeout_ms` allows.

## Consequences

- Polling pages open instead of timing out.
- A static page takes about 0.3 s longer than under the old default: on the
  test fixtures, a median of 1.02 s against 0.71 s for `networkidle` and
  0.19 s for plain `load` (five runs each, local machine). The settle step
  waits for 500 ms without requests and 300 ms without DOM changes. A page
  that keeps polling takes about 1.5 s instead of timing out; a page that
  keeps changing pays up to 3 seconds and is flagged.
- A page with a constant animation that changes classes or inline styles
  (a carousel, a ticker) may be flagged although its content is complete.
  The flag says "may"; the capture is still returned.
- Callers that relied on the old default to wait out a long, steady stream
  of requests should pass `wait_for: "networkidle"` or a selector.

## Files changed

- `src/core/page-settle.ts` (new): `settleAfterLoad`, `SETTLE_BUDGET_MS`,
  `DEFAULT_WAIT_CACHE_KEY`.
- `src/core/primitives/see.ts`, `act.ts`, `extract.ts`: default `load`, the
  opener's `settle` input and `settled` output, `may_still_be_loading`,
  cache keys.
- `src/core/primitives/diagnose.ts`: passes `may_still_be_loading` through;
  cache key.
- `src/core/primitives/judge.ts`: cache key (`compare` caches through
  `judge`).
- `src/mcp/tools/{see,act,extract,judge,compare,diagnose}.ts`: `wait_for`
  descriptions.
- Tests: `tests/default-wait.test.ts`,
  `tests/integration/default-wait.test.ts`, three fixture pages under
  `tests/fixtures/test-site/wait/`.

## Amendment (4.0.1): content that is visibly still on its way

The settle step ended once the DOM had been quiet for 300 ms. Three common
cases passed that check as an empty shell, without the flag: an app that
renders into an empty mount point a second after load, content that waits
for one slow request, and a page that only says "Loading…" with no other
loading signal.

Within the same 3-second budget the step now also waits for:

- the page's fetch and XHR requests that have started and not finished,
  counted from before the navigation (`trackRequests` in
  `src/core/page-settle.ts`);
- an app mount point (`#app`, `#root`, `#__next`, `#__nuxt`, `#svelte`)
  that has nothing in it;
- a rendered element whose only text is a loading message.

When one of them is still there at the end of the budget,
`may_still_be_loading` is set. When they clear, the rest of the budget is
used to let the DOM settle again. Content that arrives in the last 300 ms
is flagged as well: the DOM check needs 300 ms without changes, and the
budget is not extended to make room for it.

A mount point or loading message that is not rendered (`display: none`,
`visibility: hidden`, zero opacity) does not hold the wait. A loading
message counts when it is all the text of its element, also when that
element holds an icon or has its dots in elements of their own.

Decision 2 still holds for traffic that does not hold back content: a page
that polls sends short requests, and the step does not wait for the stream
to stop, only for a moment with no request open. A page that keeps one
request open for good (long polling) now waits out the budget and is
flagged. That is a false flag on a page whose content may be complete; it
was judged better than capturing an empty shell without one.
