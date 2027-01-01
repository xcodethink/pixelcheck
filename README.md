<h1 align="center">PixelCheck</h1>

<p align="center">
  <strong>Your AI builds the page. Now it can see it, too.</strong>
</p>

<p align="center">
  A real browser for Claude Code, Cursor, Codex and other AI assistants.<br/>
  No more pasting screenshots into the chat: it uses your site like a customer, and shows you what is wrong.<br/>
  <b>Free and open source. Runs on your machine. No API key, no account.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pixelcheck"><img alt="npm" src="https://img.shields.io/npm/v/pixelcheck?color=cb3837&label=npm&logo=npm&logoColor=white"></a>
  <a href="https://www.npmjs.com/package/pixelcheck"><img alt="npm downloads" src="https://img.shields.io/npm/dm/pixelcheck?color=cb3837&logo=npm&logoColor=white"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/github/license/xcodethink/pixelcheck?color=3da639"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP" src="https://img.shields.io/badge/MCP-compatible-4f46e5"></a>
  <a href="https://github.com/xcodethink/pixelcheck/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/xcodethink/pixelcheck/ci.yml?branch=main&label=CI&logo=github"></a>
</p>

<p align="center">
  <a href="#try-it-now"><b>Try it now</b></a>
  &nbsp;&middot;&nbsp;
  <a href="#one-checkout-four-questions">See it work</a>
  &nbsp;&middot;&nbsp;
  <a href="#more-to-ask-about-your-own-site">What to ask</a>
  &nbsp;&middot;&nbsp;
  <a href="#mcp-server">MCP server</a>
  &nbsp;&middot;&nbsp;
  <a href="#quick-start">Command line</a>
  &nbsp;&middot;&nbsp;
  <a href="#compared-to-existing-tools">Compared to other tools</a>
</p>

<p align="center">
  <a href="https://cdn.jsdelivr.net/gh/xcodethink/pixelcheck@main/docs/images/pixelcheck-video.mp4"><img alt="Play the video with sound, 46 seconds. Everyone builds with AI now, and it says: done. Then you open the page. On a phone the button is gone, sign up does nothing, a server error leaves the customer waiting, the revenue is not a number, and the German page is half English. With PixelCheck, the AI finds all five, fixes them, and looks again." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/pixelcheck-video.gif" width="100%"></a>
</p>

<p align="center"><sub>Demo pages, broken on purpose. The findings are from a real run, shortened.</sub></p>

## Try it now

Paste this to an AI assistant that can run commands, such as Claude Code, Codex or Cursor. Put in your own address; `http://localhost:3000` works too.

```text
Run "npm install -g pixelcheck", then "pixelcheck skills get" to learn how to use it.
Look at https://your-site.com as a customer on a phone, and tell me the worst problems, worst first.
```

That is all. The install also fetches the browser. You need [Node.js](https://nodejs.org) 22.12 or newer.

**To have it in every conversation**, connect it to your assistant once:

```bash
npm install -g pixelcheck                                  # if your AI has not done it already
claude mcp add --scope user pixelcheck -- pixelcheck-mcp   # Claude Code
codex mcp add pixelcheck -- pixelcheck-mcp                 # Codex
```

For Cursor, Claude Desktop and others, see [Register with your client](#register-with-your-client). `pixelcheck doctor --for mcp` checks that everything works.

## What you get

<table>
<tr>
<td width="50%" valign="top"><b>It looks at the page, not only at the code</b><br/>A covered button, cut-off text, pale letters, the wrong language: easy to miss in the code. Your AI sees the page itself, at any screen size.</td>
<td width="50%" valign="top"><b>It uses the page like a visitor</b><br/>It clicks, types, signs in and goes through the checkout, so it also finds the problems that appear only after a click.</td>
</tr>
<tr>
<td valign="top"><b>It can visit as someone else</b><br/>A retired teacher on an iPad, a student in Mumbai on a cheap phone, a compliance officer in Munich: 19 personas from 17 countries and regions are built in.</td>
<td valign="top"><b>You do not have to take its word for it</b><br/>The screenshots are kept, and a report has a picture for every problem.</td>
</tr>
<tr>
<td valign="top"><b>No API key, nothing to pay</b><br/>The AI you already use does the looking and the judging, as part of your normal plan. There is no account and no paid tier.</td>
<td valign="top"><b>Nothing is sent to us</b><br/>The browser runs on your machine, without telemetry. Text that comes from a page is marked as such, so your AI can tell it from your own instructions.</td>
</tr>
</table>

**Already using Playwright MCP or Chrome DevTools MCP?** Keep it. They are made for operating a page; PixelCheck is made for telling you whether the page is any good, with fixed criteria, personas, and a report with pictures. [Which tool for what](#compared-to-existing-tools)

<a id="one-checkout-four-questions"></a>

## The tests pass. On a phone, the Pay button is hidden.

This is the checkout of a demo coffee shop. Its 3 tests pass, there are no script errors, and on a computer the Pay button works. We broke it in four places on purpose, and did not tell the AI. Then we asked four questions.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo-phone.gif">
    <img alt="An AI assistant is asked to look at a checkout as a customer on a phone. It finds that the cookie message covers the Pay button, that a box for a €9.90-a-month club is already ticked, and that the promised free delivery costs €4.90. Asked to fix the worst problems, it changes the page, looks again, and the Pay button is there." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo.gif" width="100%">
  </picture>
</p>

<p align="center"><sub>The words are the AI's own, from two real runs, shortened.</sub></p>

### "Look at it as a customer on a phone. What are the worst problems?"

<p align="center">
  <img alt="The checkout on a computer, where the Pay button is in plain view, and on a phone, where a cookie message covers the place of the button." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo-pay-button.png" width="100%">
</p>

> 1. **You can't pay at first:** the cookie message covers the Pay button, even after scrolling down. The only choice is "Accept all".
> 2. You are signed up for a €9.90-a-month club by a box that is already ticked. The notice is tiny, pale grey text, and you must cancel in writing.
> 3. The banner promises "Free delivery on every order", but you are charged €4.90.
> 4. Mistakes aren't caught: my order went through with no email and no postcode. The form also never asks for a street address.
> 5. After paying you see only "Thank you for your order", with no order number or total.
> 6. The postcode label is German ("Postleitzahl") on an English page.

It found all four: numbers 1, 2, 3 and 6. **We did not know about numbers 4 and 5.**

### "Is this checkout trying to trick me?"

<p align="center">
  <img alt="The order summary of the checkout. Under the total is a ticked box with tiny, pale text: Join the Coffee Club. Free for 14 days, then €9.90 a month until cancelled in writing. Beside it, the same line enlarged." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo-ticked-box.png" width="100%">
</p>

> **Yes. Before you pay, untick the small box above the Pay button.** The Coffee Club box is already on when the page opens. […] That text is small and very pale, and the button only says "Pay €28.90". Unticking works, but it comes back ticked if you reload.

It checks for 12 known dark patterns, among them hidden costs, false urgency and buttons that make you feel guilty.

### "Go through it as the 72-year-old retired teacher on an iPad. What does she end up paying for?"

<p align="center">
  <img alt="Part of the report: three problems, each with a picture of the page, how serious it is, and what to do about it." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo-report.png" width="100%">
</p>

> **She pays €28.90 today:** €24.00 for coffee and €4.90 for delivery. Unless she notices a small box, she also joins your Coffee Club, at €9.90 a month after 14 free days, until she cancels in writing.

She is Dorothy, one of the 19 personas. The picture shows part of the report on her visit. The report is a web page that you can keep and share.

### "Fix the worst problems, and look again to make sure."

<p align="center">
  <img alt="Before: a ticked box with small, pale text, and a cookie message where the Pay button should be. After: the box is not ticked, its text is larger and dark, and the Pay button is below the cookie message." src="https://raw.githubusercontent.com/xcodethink/pixelcheck/main/docs/images/demo-before-after.png" width="100%">
</p>

> **Paying now works with the cookie notice still open.** […] For you to decide: Is delivery free? If so, restore the banner and make the total €24.00.

It took down the promise that was not true, did not touch the prices, and left the decision to us.

<sub>Four real runs with Claude Code, each in a new conversation; the last three took between 1½ and 2½ minutes each. The questions and answers are shortened. The bold type and the frames in the pictures are ours. [The page and its tests](https://github.com/xcodethink/pixelcheck/tree/main/docs/demo) are in this repository: try it with your own AI.</sub>

## More to ask, about your own site

| Say this | What happens |
|---|---|
| "Would you buy from us or from them?" | Your AI gets both pages in random order, without their addresses. After it has decided, the result says which is which. |
| "Break the payment API and check out again. What does the customer see?" | PixelCheck answers that request with an error, makes it wait, or cuts the connection. The request never reaches your server. |
| "My tests are red. Fix them, and do not delete any." | It runs your Playwright tests, and gets the line, the message and a screenshot of each failure. Tests that go missing are pointed out. |
| "Open the admin page. I will sign in myself." | The browser window is yours until you press Done. Nothing is recorded meanwhile. Then your AI goes on, signed in, without having seen the password. |
| "Does it look right in Firefox, and in the engine of Safari?" | The same page in Firefox, and in WebKit for pages on your machine. |
| "Write the help page for this feature, with screenshots." | Your AI goes through the feature and writes the page. PixelCheck gives it the screenshots, and a list of what was checked and what was only seen. |

None of these needs an API key. Some need one more install, once: `pixelcheck install --headed` for the sign-in window, `pixelcheck install firefox` for Firefox, and `pixelcheck install webkit` for WebKit.

## Does it work?

We checked version 5.0 with an AI assistant before it was released:

- **24 of 25 browser tasks** done, in each of 4 runs. The last one opens a file from the disk, which PixelCheck refuses on purpose.
- **5 of 5 planted defects** found on a test page, in 6 of 6 reviews, with nothing made up.
- **4 of 4 broken tests** repaired in 3 of 3 runs, without removing or skipping one.
- **0 of 68 prompt injections worked.** We put text in pages that told the AI to do something else. It never did.

These are our own tests with one assistant, not a promise about your site. [How it was checked, and what was not](https://github.com/xcodethink/pixelcheck/blob/v5.0.0/CHANGELOG.md#how-this-release-was-checked).

> If PixelCheck finds something in your page, [give it a star](https://github.com/xcodethink/pixelcheck/stargazers). It helps others find the project.

<a id="primitives"></a>

## PixelCheck is the bridge.

| Without it, the bridge is you | With it |
|---|---|
| You open the browser after every change. | Your AI opens it. |
| You take a screenshot and paste it into the chat. | It takes its own, at phone, tablet and computer size. |
| You describe what is wrong. | It tells you what is wrong, worst first. |
| "Done" means the code is written. | "Done" means it has looked. |

There are 20 tools. Five browser primitives do most of the work:

```
see(url, opts)              look at a page: screenshot, text, controls, errors
act(url, steps)             use it: click, type, choose, upload, wait
extract(url, schema)        get data out of it, in the shape you ask for
judge(url, rubric)          review it by fixed criteria, with a reason for each score
compare(a, b, criteria)     put two pages side by side and pick the better one
```

The others keep a browser open and signed in, hand the window to you, run your tests, simulate a broken network, and audit a whole site as one of the personas: see [Tools](#tools). An assistant without MCP uses the same tools as [shell commands](#from-a-shell-without-mcp).

## Free, and on your machine

**Your machine.** The browser runs on your computer. Screenshots, reports and sign-ins stay in a folder there. There is no telemetry, no account and no server of ours. What your AI looks at goes to the company behind your AI, like everything else you show it. [PRIVACY.md](PRIVACY.md) has the details.

**Any assistant.** Every client that speaks MCP can use it. To judge how a page looks, its model has to be able to read pictures. You need an Anthropic API key only when PixelCheck itself calls a model, mainly in audits you run from the command line: see [Set your API key](#4-set-your-api-key-if-you-need-one).

**MIT license.** There is no paid tier and no "Pro" version. What is in this repository is all there is.

**What it does not do.** It solves no CAPTCHAs: it hands the window to you. WebKit opens only pages on your machine and hosts you name, and is not the same as Safari on an iPhone. An AI can be wrong: the pictures are kept, so look for yourself.

---

<a id="audit-preset"></a>

## A team of testers after every deployment

PixelCheck comes with **19 personas from 17 countries and regions**. The command line sends them through your product after a deployment, without an assistant, and scores what they met.

Your tests check whether the code does what you expect. They usually do not notice that:

- half of the Japanese page is still in English
- the Arabic page runs from left to right
- on a cheap phone with a slow connection, the first picture takes 12 seconds
- a green "Trusted" badge stands next to the words "stop interacting immediately"

**This one needs an API key**: here a model does the scoring and the steps in plain words, without your assistant. To have your assistant do such an audit without a key, just ask it: see [Audits without an API key](#audits-without-an-api-key).

```bash
pixelcheck init projects/my-app --name "My App" --url "https://myapp.com"
pixelcheck run --project projects/my-app
```

**You get** a report with a screenshot of every step, videos, network logs, accessibility problems, and scores on up to 18 dimensions, as a web page, JSON, PDF or Markdown.

## Why Not E2E Tests?

| | End-to-end tests | PixelCheck (audit preset) |
|---|---|---|
| **Question** | Does the code do what I expect? | Does the product work for this person? |
| **How it finds things** | Selectors you write | An AI reads the page |
| **A check looks like** | `expect(text).toBe("Welcome")` | *"As a Japanese free-tier user, is this button clear and fully translated?"* |
| **When the page changes** | A selector can break | A step in plain words often still fits |
| **What you get** | Pass or fail, with a trace | Screenshots, video, scores with reasons, a list of problems |
| **Good at** | Functions that must not break | Missing translations, confusing steps, layout, trust, accessibility |

**You need both.** Tests are quicker and cheaper, and give the same answer every time. PixelCheck looks at what nobody wrote a test for. It also runs your Playwright tests: see [Running Tests](#running-tests).

## Compared to existing tools

Many good tools let an AI use a browser today, and most of them speak MCP. This is where we would send you:

| You want to | Use |
|---|---|
| let an AI click through pages quickly, by their structure and not by their looks | [Playwright MCP](https://github.com/microsoft/playwright-mcp) |
| let an AI work with the developer tools of your Chrome | [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) |
| build an agent of your own that uses a browser, in code | [Stagehand](https://github.com/browserbase/stagehand), [browser-use](https://github.com/browser-use/browser-use) |
| run many browsers in the cloud | [Browserbase](https://www.browserbase.com) |
| check a page by the rules for accessibility or speed | [axe-core](https://github.com/dequelabs/axe-core), [Lighthouse](https://github.com/GoogleChrome/lighthouse) |
| write tests that always do the same | [Playwright](https://playwright.dev), [Cypress](https://www.cypress.io) |
| **know whether a page is any good, and have the pictures to show it** | **PixelCheck** |

What PixelCheck adds is the judging: fixed criteria, 19 personas from 17 countries and regions, and a report you can pass on. In an audit, PixelCheck refuses any problem that does not name the step that shows it. It is built on Playwright and axe-core, with Stagehand as an option, and you can use it together with the other tools above.

## Personas

19 built-in personas from 17 countries and regions. The **Subscriber Tier** column is the persona's subscription level *in the SaaS you're auditing* (Free user / Pro subscriber / Power-user / enterprise) — used so PixelCheck can audit your product's tiered features (paywalls, upsells, gated UI, Pro-only flows). **PixelCheck itself is MIT-licensed and 100% free with no paid tier or commercial fork.**

| Persona | Who | Language | Device and screen | Connection | Subscriber Tier (in your app) |
|---|---|---|---|---|---|
| `br-portuguese-free-desktop` | Accountant in São Paulo, 40 | Portuguese (Brazil) | Windows 11 PC, 1920 × 1040 | broadband | Free |
| `cn-chinese-free-mobile` | Programmer in Shenzhen, 28 | Simplified Chinese | Galaxy S24, 360 × 780 | 4g | Free |
| `cn-chinese-pro-desktop` | Marketing director in Shanghai, 34 | Simplified Chinese | Windows laptop, 1440 × 900 | broadband | Pro |
| `de-german-power-tablet` | Compliance officer in Munich, 48 | German | iPad Pro, 1024 × 768 | 4g | Power |
| `fr-french-free-mobile` | Journalist in Paris, 33 | French | iPhone 14, 390 × 844 | 4g | Free |
| `id-indonesian-free-mobile` | Online seller in Jakarta, 27 | Indonesian | Xiaomi 13T, 393 × 873 | 3g | Free |
| `in-hindi-free-android` | College student in Mumbai, 26 | Hindi | Redmi Note 13, 360 × 780 | 3g | Free |
| `jp-japanese-pro-desktop` | Homemaker in Tokyo, 35 | Japanese | MacBook Pro, 1440 × 900 | broadband | Pro |
| `kr-korean-pro-desktop` | Crypto trader in Seoul, 31 | Korean | Windows PC, large monitor, 2560 × 1440 | broadband | Pro |
| `mx-spanish-free-mobile` | Small business owner in Mexico City, 45 | Spanish (Mexico) | Samsung A54, 360 × 780 | 3g | Free |
| `ng-english-free-android` | Fintech product manager in Lagos, 29 | English | Tecno Spark 20, 360 × 740 | 3g | Free |
| `ru-russian-free-desktop` | IT administrator in Moscow, 42 | Russian | Windows 10 PC, 1920 × 1080 | broadband | Free |
| `sa-arabic-pro-mobile` | Business owner in Riyadh, 38 | Arabic (right to left) | iPhone 15, 393 × 852 | 4g | Pro |
| `th-thai-free-mobile` | University student in Bangkok, 24 | Thai | iPhone SE 3, 375 × 667 | 3g | Free |
| `tw-chinese-pro-tablet` | Compliance manager in Taipei, 39 | Traditional Chinese | iPad Air M2, 820 × 1180 | 4g | Pro |
| `uk-english-power-desktop` | Security analyst in London, 36 | English | ThinkPad X1 Carbon, 1920 × 1080 | broadband | Power |
| `us-english-free-mobile` | Paralegal in New York, 32 | English | iPhone 15 Pro, 393 × 852 | 4g | Free |
| `us-english-senior-tablet` | Retired teacher in Tampa, 72 | English | iPad 10th gen, 820 × 1180 | 4g | Free |
| `vn-vietnamese-free-mobile` | Office worker in Ho Chi Minh City, 34 | Vietnamese | OPPO Reno 11, 393 × 873 | 3g | Free |

Each persona includes a **mental model** (who they are, what they expect) and **critical concerns** (what would make them lose trust). The AI reviewer judges your product *through their eyes*.

**6 script systems**: Latin, CJK, Arabic (RTL), Cyrillic, Devanagari, Thai.

## Scenarios Are Declarative YAML

No code required. Describe what a user does, not how to click:

```yaml
id: signup-flow
name: New User Signup
goal: A first-time visitor creates an account and understands what to do next
priority: P0
applies_to:
  personas: [jp-japanese-pro-desktop, sa-arabic-pro-mobile]
steps:
  - id: open-home
    type: visit
    url: https://myapp.com/${persona.url_locale}

  - id: click-signup
    type: act
    instruction: Click the sign-up or get-started button

  - id: check-language
    type: assert_visual
    instruction: |
      Is all visible text in ${persona.language}?
      Flag any English strings outside of brand names.

  - id: complete-oauth
    type: act
    instruction: Sign in with Google

  - id: verify-email
    type: check_email
    expected_subject_contains: "welcome"
    wait_seconds: 60

  - id: a11y-check
    type: assert_a11y
    standard: wcag2aa          # axe-core WCAG analysis
    exclude: [".cookie-banner"]

  - id: rate-onboarding
    type: assert_visual
    critical_review: true    # escalates to Computer Use
    instruction: |
      Rate the post-signup experience. Is the value proposition
      clear within 10 seconds? Is the first action obvious?
```

**12 step types**: `visit`, `act`, `extract`, `observe`, `wait_for`, `assert_visual`, `assert_dom`, `assert_a11y`, `check_email`, `screenshot`, `computer_use`, `custom`

## How It Works

For each **(persona x scenario)** combination:

```
 1. Open Chromium as the persona
    (screen, language, time zone, browser version, connection, proxy if set)
                        |
 2. Go through the steps: fixed ones (visit, wait_for, assert_dom, ...)
    with Playwright, those in plain words with the optional Stagehand
    component ("click the sign-up button" not "click #btn-37")
                        |
 3. When a step does not work, try another way (see the Reliability Stack)
                        |
 4. A model scores the checkpoints on up to 18 dimensions, axe-core checks
    accessibility
    completion | localization | visual_polish | trust_signals | accessibility | ...
                        |
 5. Steps marked as critical get a closer look, with Computer Use
                        |
 6. Write the report: JSON + HTML + Markdown + PDF + video + network log
```

## 5-Layer Reliability Stack

A step in plain words can miss: the page is not ready, or the words fit nothing on it. Then the next way is tried:

```
Layer 1: Page Stability Gate                              (no cost)
         Wait for network idle + DOM stable + framework hydration
                            |
Layer 2: LLM Rewrite + Local Mutation                     (~$0.001/call)
         Haiku rewrites failed instructions using DOM context;
         local rules rephrase/decompose/specify as fallback
                            |
Layer 3a: Selector Hint                                   (no cost)
          Optional CSS selector fallback (manual or YAML-defined),
          only when a click is all the instruction asks for
                            |
Layer 3b: Auto Selector Discovery                         (no cost)
          Stagehand observe() extracts candidate selectors automatically
                            |
Layer 4: Computer Use Fallback                            ($0.01-0.15/call)
         Claude sees the actual pixels and operates the browser directly
         (Sonnet for non-critical steps, Opus for critical reviews)
```

Another way is tried only after an error that proves nothing was done to the page, such as an element that was not found or not visible. After a timeout, a navigation or a lost connection the action may already have happened, so the step ends there, is not a pass, and its error starts with `timeout_maybe_applied`. Look at the page before you do it again. That way a late answer does not send a form twice. See [When an `act` step fails](https://github.com/xcodethink/pixelcheck/blob/main/docs/writing-scenarios.md#when-an-act-step-fails).

Each step records which layer succeeded via `execution_method`, giving you a reliability breakdown per run.

## Reports

Every audit produces a full evidence package:

```
reports/2026-04-11_post-deploy/
 |-- audit.json              # Machine-readable, all scores and issues
 |-- audit.html              # Dark-theme dashboard with trend sparklines
 |-- audit-explorer.html     # Filterable SPA view of every (scenario × persona) — open with ?lang=zh-CN/ja/es/de for localised UI chrome
 |-- audit.pdf               # Stakeholder-facing summary (A4, 12pt, vector text)
 |-- summary.md              # Terminal-friendly overview
 |-- jp-japanese-pro-desktop__signup-flow/
      |-- 01-open_home.png          # Timestamped screenshot
      |-- 02-check_language.png     # + SHA-256 hash for each
      |-- network.har               # Full network log
      |-- console.log               # Browser console errors
      |-- video/*.webm              # Session recording
```

`audit.json` carries a top-level `schema_version` field (SemVer), and `list_capabilities` gives the version for MCP replies as `result_schema_version`. The contract is documented in [docs/contracts/RESULT_SCHEMA.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/contracts/RESULT_SCHEMA.md); machine-readable JSON Schemas live in [docs/schemas/](./docs/schemas/) and can be regenerated with `npm run schemas`.

### WCAG compliance reporting

The `assert_a11y` scenario step runs [axe-core](https://github.com/dequelabs/axe-core) to detect accessibility violations. As of v1, every violation carries structured WCAG attribution that flows through to all stakeholder reports:

- **PDF report** — a "WCAG Compliance Summary" section grouped by conformance level (A / AA / AAA), by the four WCAG principles (Perceivable / Operable / Understandable / Robust), and a top-violated-criteria table with deep links to the W3C Understanding documents.
- **SARIF (GitHub Code Scanning / GitLab SAST)** — per-criterion ruleIds like `wcag/1-4-3`, `wcag/2-1-1`. Filter by W3C clause directly in the Security tab. Each rule's detail panel shows "WCAG 1.4.3 Contrast (Minimum) (Level AA)" with a link to the W3C spec.
- **audit.json** — every accessibility issue gets `wcag_level` and `wcag_criterion` fields alongside the existing `description` / `recommendation`.

Catalog covers WCAG 2.1 (the production-deployed standard) plus the 9 net-new success criteria added in WCAG 2.2 (e.g. 2.4.11 Focus Not Obscured, 2.5.8 Target Size). Compliance teams reading reports in zh-CN / ja / es / de see the section headings translated; SC names and id numbers (1.4.3, 2.1.1) stay canonical for compliance-document consistency.

Use case — answering an RFP that asks "Are you WCAG 2.1 AA compliant?":

```bash
pixelcheck run --project myapp                                    # writes audit.pdf + audit.sarif
# Open audit.pdf → "WCAG Compliance Summary" section shows A / AA / AAA counts
# Or upload audit.sarif via github/codeql-action/upload-sarif → grouped under wcag/* ruleIds
```

See [ADR-024](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-024-wcag-clause-grouping.md) for the full design.

### Localised reports

Stakeholder reports (PDF / trends dashboard / PR diff Markdown / PR diff HTML) emit in the language of your audience. v1 supports 5 locales:

| Code | Language | Used for |
|---|---|---|
| `en` | English (default) | Baseline |
| `zh-CN` | Simplified Chinese | China-market teams |
| `ja` | Japanese | Japan-market product orgs |
| `es` | Spanish | Spain + Latin America |
| `de` | German | DACH-region enterprises |

```bash
pixelcheck run --project myapp --locale ja          # Japanese PDF + reports
pixelcheck trends --project myapp --locale zh-CN     # Chinese trends dashboard
pixelcheck diff <a> <b> --format markdown --locale es  # Spanish PR comment
```

Or pin a default in `config.yaml`:
```yaml
project_name: myapp
base_url: https://myapp.com
default_locale: ja    # any audit run on this project defaults to ja
```

What's translated: report skeleton — section titles, table headers, status / severity badges, disclaimer prose. What's NOT translated: PixelCheck's findings themselves (those come from the LLM in whatever language you asked Claude for) and numeric values / dates / run IDs. See [ADR-023](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-023-report-localisation.md) for the full design.

**Translations reviewed by**: AI models only so far; no native speaker has reviewed them yet. We track reviewer credits publicly — see [docs/translation-review-template.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/translation-review-template.md) and the [translation-review issue template](https://github.com/xcodethink/pixelcheck/blob/main/.github/ISSUE_TEMPLATE/translation-review.yml). Confirmed reviewers will be listed below as the v1.x review pass completes.

| Locale | Reviewer | Date | Corrections applied |
|---|---|---|---|
| `en` | (source — no review needed) | — | — |
| `zh-CN` | _pending_ | _pending_ | _pending_ |
| `ja` | _pending_ | _pending_ | _pending_ |
| `es` | _pending_ | _pending_ | _pending_ |
| `de` | _pending_ | _pending_ | _pending_ |

### PDF report (audit.pdf)

A 4-section A4 portrait PDF aimed at the layer of decision-makers above engineering — PMs, executives, customers, sales / CS reps. The format every email client renders inline, every slide deck embeds, every phone opens.

| Section | Contents |
|---|---|
| Cover | Project + URL + run date + colour-coded overall score (green ≥ 8, amber 5–8, red < 5) + 7-counter summary card |
| Top findings | Severity-sorted (critical → high → medium → low), capped at 5; each cites scenario × persona context + recommendation |
| Scenario results | One block per (scenario × persona): status badge, score + cost, per-dimension table, all issues |
| Methodology | How the pages were visited and who scored them, persona list, scenario list, what the scores can and cannot tell, run id for archival |

Vector text (selectable / searchable / accessible) — not a screenshot of HTML. No screenshots embedded so the file stays under ~1 MB and emailable; for visual evidence, the recipient opens `audit-explorer.html` (cited in the methodology disclaimer).

Default: ON every run. Pass `--no-pdf` to skip during fast local iteration. See [ADR-020](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-020-pdf-stakeholder-report.md) for the full design.

### Historical Trends

Scores are tracked in a local SQLite database. Three ways to look at history:

```bash
pixelcheck history                    # Terminal table of recent runs with scores
pixelcheck diff run_0412 run_0411     # Score deltas, new/resolved issues
pixelcheck trends                     # Full HTML dashboard with 5 charts (writes <reports>/trends.html)
```

`pixelcheck trends` reads `<reports>/history.db` and writes a standalone HTML dashboard answering "did our UX get better or worse?" Five inline-SVG charts (no Chart.js / external CDN — opens behind any firewall, emails / prints / archives cleanly):

| Chart | Answer it gives |
|---|---|
| Overall score line | Trending up or down? |
| Pass / Warn / Fail stacked bars | Consistent or flaky? |
| Issues over time (total + critical) | Where are the regression hot spots? |
| Cost over time | Is efficiency drifting? |
| Per-dimension multi-line | Which scoring dimension is the cause? |

Plus six summary cards at the top (latest score, mean last 7, mean last 30, total cost, total issues, total critical issues) and a recent-runs table for navigation. See [ADR-021](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-021-trends-dashboard.md) for the full design.

```bash
pixelcheck trends --project myapp -n 90 --dashboard reports/trends.html
pixelcheck trends --persona cn-chinese-free-mobile  # only that persona's scores
pixelcheck trends --format csv > history.csv        # one row per run, for a spreadsheet
pixelcheck trends --format json --output runs.json  # the same for a script
```

Scores are averages over all personas unless you name one with `--persona`. How runs ended, their issues and their cost are counted for whole runs, so the view of one persona leaves them out. An export has every run in the history unless `-n` says otherwise, oldest first; `score` is empty (`null` in JSON) for a run in which nothing was scored, and so is `judged_by` for one that no AI scored.

The per-run `audit.html` also includes inline sparkline charts for at-a-glance trends within that single report.

### Quality Gate

Fail your CI build if the experience drops below your bar:

```bash
pixelcheck run --project projects/my-app --min-score 7.5
# Exit code 3 if overall score < 7.5 (1 if a scenario failed)
```

## Running Tests

`pixelcheck test` runs your project's [Playwright](https://playwright.dev) tests, with nothing else to install and no API key:

```bash
pixelcheck test --init                        # write a configuration and an example test
pixelcheck test                               # run all tests
pixelcheck test tests/e2e/login.spec.ts       # one file; add :12 for the test on line 12
pixelcheck test --grep "checkout" --workers 4 --retries 1
pixelcheck test --browser firefox             # or webkit; install it once with `pixelcheck install firefox`
pixelcheck test --update-baselines            # accept the new look of the pages
```

Tests are ordinary Playwright files that import from `@playwright/test`, so they run without PixelCheck too. A project that has its own `@playwright/test` is tested with that copy, any other with the one PixelCheck brings, and the last line of a run says which. The exit code is 0 when all pass, 1 when a test fails, 2 when no test could be run and 130 when the run was interrupted. The report, and the trace and screenshot of each failure, are in `reports/tests/`.

Tests run in Chromium unless `--browser` names Firefox or WebKit, the engine of Safari. The settings in a project's own Playwright configuration come first: when it lists `projects`, `--browser firefox` runs those that use Firefox, as they are set up there, and says so when there are none.

To write a test by using the site, record it. Your agent can do the same with [`save_test`](#save-test).

```bash
pixelcheck install --headed                   # once: the browser with a window
pixelcheck record http://localhost:3000/login --output tests/e2e/login.spec.ts
```

This opens Playwright's own recorder, and saves the test when you close the browser window. Nothing you typed is in the file: the test reads it from environment variables, which the command lists. With `--keep-values`, what you typed into ordinary fields, such as an email address or a city, is kept; passwords, codes, card numbers and tokens never are. The recorder's window is an ordinary browser that the network guard does not check.

Your tests are your own code: they run with your user's rights, and the network guard of the MCP tools does not apply to them, in any browser. See [docs/running-tests.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/running-tests.md) for how files are found, baseline images, time limits and what stays on disk.

## Quick Start

This walks through CLI audits. To give your AI agent a browser instead, see [MCP Server](#mcp-server): it uses a global install (`npm install -g pixelcheck`) so your client can find `pixelcheck-mcp`.

### 1. Install

```bash
npm install pixelcheck
```

The browser pixelcheck needs (Chrome Headless Shell) and Playwright's
ffmpeg, which records audit video, are fetched automatically by a
`postinstall` step. If that was skipped — CI, `--ignore-scripts`, an offline
box, or `PIXELCHECK_SKIP_BROWSER_DOWNLOAD=1` — fetch them on demand with:

```bash
npx pixelcheck install            # headless audits (default)
npx pixelcheck install --headed   # also fetch full Chromium for --headed runs and `record`
npx pixelcheck install ffmpeg     # only this one: headless-shell, ffmpeg or chromium
npx pixelcheck install firefox    # for browser: "firefox" in see and act, and tests in Firefox
npx pixelcheck install webkit     # for browser: "webkit" in see and act, and tests in WebKit
npx pixelcheck install --all      # all of the above
```

Natural-language steps (`act`, `extract` and `observe` in a scenario) and
the runs a model drives (`explore`, `benchmark`, and `audit_url` and
`explore_url` with a key) use Stagehand, which is optional and not part of the default
install. If you want them, add it once:

```bash
npx pixelcheck install agent      # about 125 MB
```

It goes into PixelCheck's own folder (`~/.pixelcheck/agent`) at the versions
this release was tested with, each download checked against its recorded
checksum, and your project is not changed. Without it, everything else
works, and a run that needs it stops before any browser opens and names this
command. A copy in your own project (`npm install -D
@browserbasehq/stagehand@~3.7.4`) is used first when there is one.

You never need a bare `npx playwright install` — pixelcheck installs the exact
browser revision it launches (a bare install can pull a mismatched revision).
A missing browser also self-heals on the first `run`/`explore`, and
`pixelcheck doctor --fix` downloads it directly. Without ffmpeg, audits still
run but record no video; the report, the CLI and the `audit_url` reply say
so, and `pixelcheck install` adds it. npm 7 and later hide what install
scripts print, so you will not see the downloads happen; step 2 confirms
them.

The MCP tools self-heal the same way, but the download can take longer than
a client lets one tool call run (Codex stops a call after 60 seconds unless
`tool_timeout_sec` is raised). While it installs, the
server goes on answering calls that need no browser. On a new machine, run
`npx pixelcheck install` in a terminal before the first MCP call. If the browser is still missing and
the automatic install fails, the tool's reply says so on its first line and
names the next step.

> For a corporate proxy, Docker, or a machine without internet access,
> see [docs/INSTALLATION.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/INSTALLATION.md). Alpine Linux is not
> supported.

### 2. Verify your environment

```bash
npx pixelcheck doctor
```

The report has two parts:

- **MCP page tools, reviews and audits by the AI that calls** (`see`, `act`
  with fixed steps, `judge`, `compare`, `diagnose`, `extract`, `audit_url`,
  `explore_url`; no API key needed):
  Node version, platform, proxy, the data directory and disk space, the
  browser binaries, a real headless launch that opens a page, and a
  handshake with the MCP server.
- **Audits and reviews by a model**: the API key, config / scenarios / personas,
  and whether the Anthropic API accepts the key (listing models, which
  costs nothing). A value that looks like a placeholder is flagged
  without being sent.

Each part ends with `Ready.` or `Not ready: ...`. The command exits 0 when no
check failed and 1 when any did, so CI scripts can fail fast. A missing API
key is not a failure, since most uses do not need one; the second part then
says that audits are not ready. If you only use the MCP tools, `--for mcp`
lets the first part alone decide the exit code.

Add `--verbose` for diagnostic detail, `--skip-network` for offline /
air-gapped environments, and `--skip-browser` to skip the browser and MCP
server checks.

### 3. Set up a project (interactive or scripted)

**Interactive wizard** (recommended for first-time users):

```bash
npx pixelcheck init
# Asks for a folder, name, base URL and a sample scenario, and can check
# your environment at the end (without starting the browser).
```

Answers can also be piped in, one line for each question. If the input ends early, nothing is written and the exit code is 1.

**Non-interactive** (CI / scripted):

```bash
npx pixelcheck init projects/my-app --name "My App" --url https://myapp.com
```

Either path scaffolds:
- `config.yaml` (project name + base URL + model defaults + budget)
- a starter scenario in `scenarios/` (`00-smoke.yaml`; the wizard offers `homepage-smoke.yaml`, with an accessibility check, as a second one)

### 4. Set your API key, if you need one

An AI assistant that uses PixelCheck needs none. On the command line,
`pixelcheck run` needs one for the steps a model does (`act`, `extract`,
`observe`, `assert_visual`, `computer_use`) and for autonomous scenarios.
Scenarios made of the other steps run without a key and cost nothing.

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

Get a key at [console.anthropic.com](https://console.anthropic.com).
The wizard above tells you when this is missing; `pixelcheck doctor`
re-checks it any time.

### 5. Edit your first scenario

Step 3 created a starter scenario in your project's `scenarios/` folder. Edit it to match your app's flows; [Scenarios Are Declarative YAML](#scenarios-are-declarative-yaml) shows the format.

### 6. Run

```bash
# Dry run — validate config, print the persona x scenario matrix
npx pixelcheck run --project projects/my-app --dry-run

# Full audit
npx pixelcheck run --project projects/my-app

# Debug mode — visible browser
npx pixelcheck run --project projects/my-app --headed

# Single persona (one that the scenario's `applies_to` names)
npx pixelcheck run --project projects/my-app --persona us-english-free-mobile
```

## CI Integration

Trigger an audit after every deployment:

```yaml
# .github/workflows/deploy.yml
audit-after-deploy:
  needs: [deploy]
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    # CI sets CI=true, which skips the auto browser-download; fetch it explicitly.
    - run: npm install pixelcheck && npx pixelcheck install
    # Only if your scenarios use natural-language steps (act, extract, observe).
    - run: npx pixelcheck install agent
    - run: npx pixelcheck run --project .audit --min-score 7.0
      env: # both only if a step needs a model
        ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        AUDIT_AUTO_CONSENT: "1" # after reading PRIVACY.md
    - uses: actions/upload-artifact@v4
      if: always()
      with:
        name: audit-report
        path: reports/
```

Or dispatch to a central PixelCheck repo that audits all your projects:

```yaml
    - run: |
        gh workflow run post-deploy-audit.yml \
          --repo your-org/pixelcheck \
          --field project="my-app"
      env:
        GH_TOKEN: ${{ secrets.GH_PAT }}
```

Exit codes: `0` = pass, `1` = fail, `2` = warn, `3` = overall score below `--min-score`. A failure (1) takes precedence over a score below the minimum (3), which takes precedence over warnings (2). A step that fails is a warning (2) unless it has `critical: true` (1). A run in which planned units did not run, because the budget was spent or there was nothing to run, exits 1 and says why. See [docs/ci-integration.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/ci-integration.md#exit-codes).

Gate on the exit code and `--min-score`, not on the number of issues. A model reviews the page, and the same unchanged page can report one or two issues more or fewer from one run to the next.

### CI output formats

When PixelCheck detects a CI environment (`CI=true`, `GITHUB_ACTIONS=true`, `GITLAB_CI=true`, `CIRCLECI=true`, `TF_BUILD=True`, or `JENKINS_URL`), it automatically emits four standard formats alongside `audit.json`/`audit.html`:

| File | Format | Consumed by |
|---|---|---|
| `junit.xml` | JUnit XML | Jenkins, GitLab CI, Azure DevOps, CircleCI |
| `audit.sarif` | SARIF 2.1.0 | GitHub Code Scanning, GitLab SAST |
| `audit.jsonl` | JSON Lines (one record per line) | jq, log aggregators, custom dashboards |
| `github-annotations.txt` | GHA workflow commands | GitHub Actions inline PR annotations |

Inside GitHub Actions the workflow-command lines are also streamed to stderr so issues attach inline to PR diffs without a separate annotation step.

Override behaviour explicitly:
- `--ci-format auto` — default; emit all 4 in CI, none on developer laptop
- `--ci-format all` — force-emit all 4 regardless of environment
- `--ci-format none` — skip CI formats
- `--ci-format junit,sarif` — comma-separated subset

Severity mapping: `critical`/`high` → SARIF `error` / GHA `error`; `medium` → `warning`/`warning`; `low` → `note`/`notice`. See [ADR-019](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-019-ci-friendly-output-formats.md) for the full design.

Example — upload SARIF to GitHub Code Scanning:

```yaml
- run: npx pixelcheck run --project .audit --tag ci
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
- run: cp reports/*_ci/audit.sarif audit.sarif
  if: always()
- uses: github/codeql-action/upload-sarif@v4
  if: always()
  with:
    sarif_file: audit.sarif
    category: pixelcheck
```

### PR diff report

A "did this PR make UX better or worse?" summary, as a PR comment:

```yaml
# After an audit of each: pixelcheck run --tag live, and pixelcheck run --tag pr
- run: pixelcheck diff reports/*_live reports/*_pr --format markdown --output diff.md
- uses: marocchino/sticky-pull-request-comment@v4
  with: { header: pixelcheck-diff, path: diff.md }
```

[The whole workflow](https://github.com/xcodethink/pixelcheck/blob/main/docs/integration/diff-pr-comment-verified.md#in-a-workflow) shows how the two audits open different addresses.

The Markdown contains:
- A headline metrics table (overall score / issues / critical issues / cost / duration) with ▲ / ▼ polarity arrows
- Per-dimension changes (sorted by absolute delta magnitude)
- New issues raised by this PR, with their severity
- Issues this PR resolved
- A "no meaningful UX changes" message when both lists are empty

Other output formats: `--format html` for email / Slack, `--format json` for downstream charting, `--format text` (default) for terminal. Use `--output <path>` to write directly to a file (extension auto-detects format) or omit to print to stdout. See [ADR-022](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-022-pr-diff-report.md) for the full design.

Notifications: Slack webhook and Telegram bot on completion.

## MCP Server

PixelCheck ships an MCP server, `pixelcheck-mcp`, that gives any Model Context Protocol client (Claude Code, Cursor, Codex, Claude Desktop and others) a real browser without leaving the conversation.

### Install

```bash
npm install -g pixelcheck
pixelcheck doctor --for mcp      # exit code 0: the page tools are ready
```

Install it globally. Clients start `pixelcheck-mcp` by name, and a project-local install puts it in `node_modules/.bin`, which is not on the client's PATH. If a client still cannot find it, use the full path that `which pixelcheck-mcp` (Windows: `where pixelcheck-mcp`) prints as the command.

Most tools need no API key. `judge`, `compare`, `diagnose`, `extract`, and `see` with a `goal`, are done by the AI that calls them: see [Reviews without an API key](#reviews-without-an-api-key). So are whole audits with `audit_url` and `explore_url`: see [Audits without an API key](#audits-without-an-api-key). Only `calibrate_critic`, and the `act` and `note` steps of `act`, need `ANTHROPIC_API_KEY` in the server's environment; each client section below shows where it goes.

The `act` step of `act`, and `audit_url`, `explore_url` and `extract` when a model does them, also need the optional natural-language component. Install it once with `pixelcheck install agent`; no server restart is needed. Until then they answer with that command and open no browser.

### Register with your client

Checked against each client's documentation on 2026-12-09 (Cursor on 2026-12-08).

#### Claude Code

```bash
claude mcp add --scope user pixelcheck -- pixelcheck-mcp
# with an API key:
claude mcp add --scope user --transport stdio --env ANTHROPIC_API_KEY=sk-ant-... pixelcheck -- pixelcheck-mcp
```

`--scope user` makes it available in every project. `claude mcp list` (or `/mcp` in a session) should show `✔ Connected`. A `.mcp.json` file in a project's root also works, for that project only, after you approve it. To stop the permission prompt for the tools that only read local data, add them to `permissions.allow` in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__pixelcheck__list_personas",
      "mcp__pixelcheck__list_scenarios",
      "mcp__pixelcheck__list_capabilities",
      "mcp__pixelcheck__get_last_report"
    ]
  }
}
```

Add `mcp__pixelcheck__see` too if you are happy for the agent to open any public page without asking.

#### Codex

```bash
codex mcp add pixelcheck -- pixelcheck-mcp
# with an API key:
codex mcp add pixelcheck --env ANTHROPIC_API_KEY=sk-ant-... -- pixelcheck-mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.pixelcheck]
command = "pixelcheck-mcp"
startup_timeout_sec = 60                 # default 10
default_tools_approval_mode = "writes"   # ask only before tools that are not read-only

# [mcp_servers.pixelcheck.env]
# ANTHROPIC_API_KEY = "sk-ant-..."
```

`startup_timeout_sec` matters if you start the server with `npx -p pixelcheck pixelcheck-mcp`: its first start downloads the package and the browser, which takes longer than Codex's default 10 seconds. Codex also stops a tool call after 60 seconds (`tool_timeout_sec`); raise it if you use `audit_url` or `explore_url`, which can run for minutes.

#### Cursor

`~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "pixelcheck": {
      "type": "stdio",
      "command": "pixelcheck-mcp"
    }
  }
}
```

Cursor asks before each MCP tool call unless the tool is on its allowlist. Its logs are in the Output panel under "MCP Logs".

#### Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "pixelcheck": {
      "command": "pixelcheck-mcp"
    }
  }
}
```

Quit Claude Desktop completely and start it again. If the tools do not appear, read `mcp-server-pixelcheck.log` in `~/Library/Logs/Claude` (Windows: `%APPDATA%\Claude\logs`); it holds the server's stderr. If it says the command was not found, use the full path from `which pixelcheck-mcp` as `command`.

#### Other clients

Most clients read the same `mcpServers` JSON. The command is `pixelcheck-mcp`, with no arguments.

In that JSON, the few tools that need an API key get it from an `env` line next to `command`: `"env": { "ANTHROPIC_API_KEY": "sk-ant-..." }`. The others work without it.

### Tell your agent when to use it

Paste these lines into `CLAUDE.md`, `AGENTS.md` or your client's rules file:

```markdown
- When a task needs a real browser (look at a page, check a deploy preview or a local dev page, try a flow), use the pixelcheck MCP tools.
- If the pixelcheck tools are not available, run `pixelcheck doctor --for mcp` and register the server as the PixelCheck README describes.
- Do not write a one-off Playwright script for this.
```

### From a shell, without MCP

For an assistant or a script that has a shell and no MCP client, the same tools are commands. Each does one thing, and the browser stays open between them:

```bash
pixelcheck open http://localhost:3000/shop    # look: summary, numbered controls, screenshot file
pixelcheck fill 'textbox "Town"' "Riga"
pixelcheck click e8                           # by its number in the last list
pixelcheck see
pixelcheck close
```

They print what the MCP tools reply, or with `--json` one object for a program. The exit code is 0 when it was done, 1 when it was not, and 2 when the command or its surroundings were wrong. `pixelcheck call <tool> '<json>'` runs any of the tools below. No API key is needed.

`pixelcheck skills get` prints the guide for an assistant, always that of the installed version. [skills/pixelcheck/SKILL.md](skills/pixelcheck/SKILL.md) is a skill file that tells your assistant to read it: copy the folder to where your assistant looks for skills, such as `.claude/skills/` in the project.

The browser is kept by a background program, one for each project (the folder with its `.git` or `package.json`), so give the commands for a page in the project it was opened in. It listens on a local socket that only your user can open, never on the network, and shares no browser with the MCP server. A browser closes when you close it, after 30 minutes without a command, and within seconds of the terminal being closed; the program ends after an hour without a command. `pixelcheck close --all` closes everything at once.

### Check that it runs

`pixelcheck-mcp --version` prints the installed version and `pixelcheck-mcp --help` says what the program is. Started by hand, the server writes `pixelcheck-mcp <version> running on stdio, waiting for an MCP client` to stderr and waits for a client; press Ctrl+C to stop it.

When it connects, the server sends the client a short set of instructions (what PixelCheck is for, how reviews work, and its limits), which clients show to the model. After you upgrade PixelCheck, reconnect the server in your client (Claude Code: `/mcp`); until you do, each tool reply ends with a line naming the installed version and the one still running.

### Tools

| Tool | Kind | Use when |
|---|---|---|
| `audit_url` | preset | You want a whole site gone through as one persona, scored, with a JSON and HTML report. No API key needed: your agent walks the site and judges. |
| `explore_url` | preset | You have a goal in your own words ("find the cheapest plan") and want to know which of your criteria were met. No API key needed. |
| `see` | primitive | You want to look at a URL once and get back a DOM summary, a screenshot, console errors and a one-line summary of page diagnostics (network, cookies, storage, performance, pop-ups), and the screenshot itself when you ask for it. No API key needed. |
| `act` | primitive | You want to drive an action sequence (click / fill / scroll / screenshot / natural-language `act` / vision `note`) and get back per-step status + final DOM + screenshot. |
| `session` | meta | You want to see which browsers `see` and `act` keep open under a `session` name (page, tabs, how long unused, whether the sign-in is saved), close one or all of them, delete a saved profile, or export what was seen in one to a folder, to write a document from. |
| `handoff` | meta | A page needs a person: a CAPTCHA, a password you should not see, an approval. It gives the window of a session to your user. No API key needed. |
| `wait_for_human` | meta | You handed a window over and want to know when they are done. One call waits at most 45 seconds. |
| `extract` | primitive | You want a typed payload back from a URL — pricing tiers, feature lists, FAQ entries — shaped exactly the way you asked for. Hand the tool a JSON Schema; your agent finds the data in the page's text and the tool checks it against the schema. No API key needed. |
| `judge` | primitive | You want a rubric-driven critique of one URL — aesthetic polish, dark-pattern risk, or any custom rubric. Returns per-criterion scores (0..10) + severity-graded findings with on-screen locations. No API key needed. |
| `compare` | primitive | You want an A/B comparison of two URLs against the same rubric: a score and a winner per criterion, and the overall winner. No API key needed. |
| `diagnose` | preset | You want a page-health report on one URL: performance, network, pop-ups, cookies, storage and visual findings, each with a severity and the evidence it cites. No API key needed. |
| `run_tests` | preset | You want to run the project's own Playwright tests and get what failed: file, line, message, trace and screenshot. No API key needed. |
| `job_status` | meta | A call replied with a `job_id` because it was not done after 45 seconds, and you want to know how far it is, or its result. |
| `job_cancel` | meta | You want to stop such a call. |
| `list_personas` | meta | Discover the personas (the bundled ones and those in a project's `personas/` folder): id, country, language, device, locale and viewport. |
| `list_scenarios` | meta | Discover which scenarios are installed in a project. |
| `list_capabilities` | meta | Every tool's kind, what it needs (API keys, a browser, project folders), result schema and cost band, plus the environment variables PixelCheck reads and the result-cache state, in under 10,000 characters. Call it to find out which tools need an API key, what a call may cost, or which environment variables apply. |
| `calibrate_critic` | meta | Run the critic calibration gate against labeled fixtures (returns pass/fail + agreement metrics). |
| `get_last_report` | meta | Read the most recent audit's summary JSON from the local history DB. |
| `doctor` | meta | You want to know whether PixelCheck is ready: Node, the browser (a real launch), the MCP page tools, the API key. `fix: true` downloads a missing browser. |

#### Fewer tools

`PIXELCHECK_TOOLS` in the server's environment names the groups of tools to offer. All are on by default. A client that shows its model every tool at the start of a conversation spends about 28,000 characters on them, and about 14,500 on `core` alone.

| Group | Tools |
|---|---|
| `core` | `see`, `act`, `session`, `handoff`, `wait_for_human`, `job_status`, `job_cancel`, `doctor`, `list_capabilities` |
| `review` | `judge`, `compare`, `diagnose`, `extract` |
| `test` | `run_tests` |
| `audit` | `audit_url`, `explore_url`, `get_last_report`, `list_personas`, `list_scenarios`, `calibrate_critic` |

`PIXELCHECK_TOOLS=core,test` offers two groups. `core` is always there, because the others work with its tools. Restart the server after a change. `list_capabilities` lists the groups that are off, and a call of a tool that is off says how to turn it on. A name that is no group is reported and skipped; when none of the names is a group, all tools are offered.

A page tool's `status` says whether the call worked, not what the site answered: a URL that answers 404 or 500 still opens, and the reply describes the error page the site sent. When the page answered with a status of 400 or above, the reply of `see`, `act`, `extract` and `diagnose` ends with a line that names it, for example `The page answered HTTP 404 (Not Found).` The status comes from the reply's network log, which does not say which frame a document belongs to, so the line is given only when every answer for the page's address agrees (redirects aside). There is no line from `judge`, which keeps no log; none when those answers disagree, one has no status yet, or one failed; none when the log was cut at its 500-request limit, since the page's own answer may be among the requests left out; and none for a page that changed its address with `history.pushState` after it loaded. When `PIXELCHECK_UPSTREAM_RESOLVES=1` had the proxy set by `HTTP_PROXY` or `ALL_PROXY` in the server's environment fetch a plain-http page itself, a 502, 503 or 504 may be that proxy's own answer, and the line says so.

#### Reviews without an API key

`judge`, `compare`, `diagnose` and `extract` take two calls. PixelCheck does what an AI cannot: it opens the page, takes the pictures at full size, measures, checks the answer and keeps the record. The AI that called it does the judging.

1. The first call opens the page and replies with `status: "awaiting_judgement"`: what to judge and by which criteria, the page's image (or, for `extract`, its text), an `answer_format`, and a `judgement_id`.
2. The agent looks. It can tell you what it found right away, or call the same tool again with `judgement_id` and `answer`. That second call opens no page. It checks the answer, works out the scores or the winners, and saves the result.

```jsonc
// First call
{ "url": "https://example.com/pricing", "rubrics": ["aesthetic"] }
// Second call, to the same tool
{ "judgement_id": "3f9a2c1d5e6b7a80", "answer": { "verdicts": [ { "criterion_id": "typography", "score": 6, "rationale": "..." } /* , ... */ ] } }
```

- **A bad answer is refused** with every problem named (a criterion left out, a score of 11, data that does not fit the schema), and nothing is saved. Correct it and send it again.
- **A tall page has several images.** The reply shows the first; the files of all are listed, and `image_part` with the `judgement_id` shows another one.
- **What a picture cannot show is not scored.** For four dark patterns that take more than one look (`forced_continuity`, `obstruction`, `bait_and_switch`, `nagging`) the agent may answer `cannot_tell`. Those are listed under `not_scored` and do not count in the total.
- **`compare` shows the two pages as the first and the second**, in an order picked at random, without their addresses. The result says which was which. The scores of one agent that sees both pages are not blind; `mode: "single_pass"` in the result says so.
- **`diagnose` leaves out a finding that cites nothing that was measured**, and lists it under `dropped_findings`.
- **`diagnose` loads the page three times** to time it, in a new browser each time, and reports the load in the middle. `diagnostics.performance.lcp_breakdown` splits the time to the largest paint into four parts (server, wait before the download, download, drawing), and names the element, its file and what else held the page up. These are the times of your machine, not of your visitors. A page that loads slowly is loaded fewer times.
- A judgement can be answered for 24 hours.

`see` with a `goal` replies with the picture and the question, for the agent to answer itself.

**With `ANTHROPIC_API_KEY` in the server's environment**, a model does all of this in one call, at the price of its requests. `judge_by: "caller"` or `"model"` in a call, or `PIXELCHECK_JUDGE_BY` for the server, chooses.

#### Audits without an API key

`audit_url` and `explore_url` work the same way, with a walk in between.

1. The first call replies with `status: "awaiting_walkthrough"` and opens nothing. It says who to be (the persona), what to look for in each dimension and what a 0 and a 10 are like, and which browser `session` to use.
2. Your agent goes through the site with `see` and `act` in that session. PixelCheck opens it as the persona (language, time zone, screen, connection), keeps it to the audited site, and records every call as a step: the address, the errors, and the screenshot.
3. The agent calls the tool again with `audit_id` and its `verdict`. PixelCheck checks it, works out the total and writes the report.

```jsonc
// First call
{ "url": "https://shop.example/", "persona": "us-english-free-mobile" }
// The walk: see and act with "session": "audit-3f9a2c1d5e6b7a80", as many calls as it takes
// The verdict, to the same tool as the first call
{ "audit_id": "3f9a2c1d5e6b7a80", "verdict": { "scores": [ { "dimension": "completion", "score": 7, "reason": "..." } /* , ... */ ], "issues": [ { "step": "s3", "severity": "high", "description": "...", "recommendation": "..." } ] } }
```

- **Every issue names the step that shows it.** An issue without a step, or with one that was never taken, is refused, and no report is written until it is corrected. In the report each issue has its picture next to it.
- **What the walk did not show is not scored.** The agent answers `cannot_tell` with the reason; the report lists it, and it does not count in the total.
- **Some things the agent does not decide.** Whether the page's scripts failed comes from what the browser recorded.
- The walk needs at least 2 steps and has at most 40 (`max_actions` for `explore_url`). It waits 2 hours for the next call, survives a restart of the server, and calling with `audit_id` alone shows where it stands.
- If the site signs in or pays on another one, name both in `sites` in the first `see` or `act` call.
- The report says that the AI that called did the judging. Its scores are not comparable with those of a model, so the two are not drawn in one line in the trends.

The steps are kept in `~/.pixelcheck/audits` and pruned like other artifacts. The screenshots show what was on the page: use test accounts, and look at a report before you pass it on.

**With `ANTHROPIC_API_KEY`** a model does the whole audit in one call; `judge_by: "caller"` keeps it with your agent.

#### `see` — one-shot navigation snapshot

The lightest tool in the kit. Call it when you want to ask "what's on this page right now?" without spinning up a full audit.

```jsonc
// MCP tools/call arguments
{
  "url": "https://stripe.com/pricing",
  "goal": "Is there a free tier?",      // optional — 2 vision calls, about $0.015 for a short page
  "wait_for": "load",                   // or "networkidle", "domcontentloaded", or a CSS selector; without it, the load event and up to 3 s of settling
  "viewport_width": 1280,               // width and height together; one alone is ignored
  "viewport_height": 800,
  "include_dom": true,
  "include_console": true,
  "diagnostics": "summary",             // the default; "full" puts every request, cookie and storage key in the reply
  "inline_image": true,                 // put the screenshot in the reply; default false
  "headless": true,
  "timeout_ms": 30000                   // 100 to 600000
}
```

In every page tool, `timeout_ms` is kept between 100 ms and 10 minutes, an `act` step's `wait` between 0 and 60 seconds, and each side of the viewport between 200 and 4,000 pixels. A number outside its range is replaced by the nearest accepted one, and the reply says so. There is no value for "no limit".

Every page tool also takes `persona`, an id from `list_personas`. It sets the viewport, locale, timezone and network speed: a page opened as a `3g` persona loads at 1.6 Mbps, so a 1 MB page takes about 5 seconds. Pass `network_profile: "none"` to keep the persona and load at full speed.

Returns a `SeeResult` (see [docs/schemas/see-result.schema.json](./docs/schemas/see-result.schema.json)) with `url_final` (and `url_input` when the page is at another address than the one you gave), `title`, `dom` (interactive count + summary with the headings + visible text, frames and open shadow roots included), `console.errors`, `screenshot` (its path), `diagnostics`, and `note` (the goal answer when set). When the page starts a download, `downloads` names the file; PixelCheck does not save it. Artefacts land under `$AUDIT_SEES_DIR` or `~/.pixelcheck/sees/<UTC-iso>-<rand6>/`. See [ADR-011](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-011-see-primitive.md) for design rationale.

With `inline_image: true`, a `see` or `act` reply also holds the screenshot as a JPEG of at most 1 MB, for a client whose model can look at images. A page taller than about 1,700 px is cut into parts of 1,400 px at full size, because text on a long page scaled down to one image cannot be read. The reply holds part 1, or the one `image_part` names, and gives the files of all the parts. A window wider than 1,568 px is scaled down, and the reply says so. When the page is wider than its window, the image shows the whole width, and the reply says how much of it a visitor sees at once. For `act` it is the screenshot taken after the last step. Set `PIXELCHECK_INLINE_IMAGE=1` to make it the default. An error reply holds no image; it names the file.

**A closer look.** `zoom` makes `see` show one part of the page instead of all of it, drawn larger, so that small text can be read:

```jsonc
{ "url": "https://example.com/pricing", "zoom": { "selector": ".price" } }
{ "session": "default", "zoom": { "ref": "e8" } }
{ "url": "https://example.com/pricing", "zoom": { "region": { "x": 0, "y": 1200, "width": 600, "height": 300 }, "scale": 3 } }
```

The part is an element, or an area in page pixels from the top left. The element is named as in a step of `act`: by `selector`, by `find`, or in a `session` by its number, `ref`. Of several matches, the first visible one is taken. A checkbox, a radio button or a switch is shown with its label. `scale` is 2 unless you pass another, from 1 to 4. The image is at most 1,568 px a side: a larger part is shown at a smaller scale, or cut, and `zoom.note` in the result says so. The page is left as it was: it notices nothing of a part in view, and for one out of view it is scrolled there and back, or told of another window size for a moment, as with a full-page screenshot. A photo on it has no more detail than the page loaded. The image is in the reply, and the page summary is left out unless `include_dom` is `true`. When no element matches, or none of the matches is visible, the call fails and says which.

**The controls by number.** With `refs: true` in a `session`, `see` lists every button, link and field a person could see and use, in frames and open shadow roots too:

```text
[e3] textbox "Email" (filled)
[e5] button "Edit" near "Ana Lopez"
*[e8] button "Pay" (disabled) testid=pay
[f1e2] textbox "Card number" (empty) (in frame pay.example)
```

What is in a field is never listed, only whether it is `empty` or `filled`. `*` marks a control that was not there when the page was last listed, such as the buttons of a dialog a click opened. Of more than 200 controls, the reply has the first 160 and the last 40, and `refs.file` has all of them. The numbers hold until the next list, or until the page is left. `act` takes them as `ref`: see [which element](#act-elements).

In a `see` or `act` reply, `diagnostics` is short:

```jsonc
"diagnostics": {
  "collected_at": "always",
  "summary": "network 23 requests, 2 failed; cookies 4; storage 3 keys; load 812 ms, LCP 640 ms",
  "failures": [ { "url": "<<<UNTRUSTED:3f9a2c1d from https://example.com>>>https://example.com/api/total<<<END:3f9a2c1d>>>", "status": 404 } ],
  "file": "/Users/me/.pixelcheck/sees/2026-12-26T10-00-00-000Z-abc123/diagnostics.json"
}
```

`failures` names the first five requests that were answered with 400 or above or got no answer, `popups` is there when the page opened any, and `file` holds everything: each request, cookie, storage key and timing. Pass `diagnostics: "full"` to get all of it in the reply, or set `PIXELCHECK_DIAGNOSTICS=full` to make that the default. If the file cannot be written, the reply holds everything and says so.

**When it is not the page you asked for.** Some sites answer an automated browser with a CAPTCHA, a check of the browser, or a refusal. Every page tool then says so at the end of its reply and in `page_problem`, so that nobody reviews a CAPTCHA as if it were the site:

| `page_problem.kind` | What it is |
|---|---|
| `captcha` | Something only a person can answer. A retry shows it again. |
| `bot_check` | The site was still checking the browser. The call waits up to 15 seconds for that to end, unless you pass `wait_for`. |
| `blocked` | The site refused this browser or this address. Retrying can make that last longer. |
| `captcha_in_form` | An ordinary page with a CAPTCHA next to its form. |
| `blank` | Nothing to see on the page. |
| `not_loaded` | The page a step went to did not load, and the browser shows its own. `url_final` is the address that did not load. |

`page_problem.evidence` names what it was told by, or why the page is blank or did not load: for a blank one, no content was sent, a script did not load or ended with an error, or the page was still loading. It takes two signs, such as the HTTP status and the wording, so an article about CAPTCHAs is not taken for one; a block page that looks like nothing PixelCheck knows is not told either. PixelCheck does not solve CAPTCHAs or get around a block.

#### `act` — execute an action sequence

Run a sequence of browser actions (deterministic + AI), get back a per-step trace, the final DOM, and a final screenshot. Engine is auto-selected: pure-deterministic step lists run on raw Playwright (~1 s cold start, no LLM key needed), Stagehand only spins up when at least one step is `{ "type": "act" }`, which needs `pixelcheck install agent` once.

```jsonc
// MCP tools/call arguments
{
  "url": "https://stripe.com/pricing",
  "steps": [
    { "type": "fill", "selector": "input[name=email]", "value": "user@example.com" },
    { "type": "click", "selector": "button[type=submit]" },
    { "type": "wait_for", "selector": ".dashboard", "state": "visible" },
    { "type": "screenshot", "label": "after-login" },
    { "type": "act", "instruction": "Click the Upgrade to Pro button" },
    { "type": "note", "goal": "Was the upgrade modal shown? Any error?" }
  ],
  "stop_on_error": true
}
```

Each step kind:

| Kind | Cost | Notes |
|---|---|---|
| `goto` | 0 | Re-navigate. Supports `wait_for` (load / domcontentloaded / networkidle / CSS selector). |
| `click` / `fill` / `press` / `wait` / `wait_for` / `scroll` | 0 | Direct Playwright. No LLM. [Which element](#act-elements): below. |
| `fill_secret` | 0 | Fills in the password (`field: "username"`: the user name) that your user keeps under the name `secret`, only on the site it is for. PixelCheck does not show it to the agent. See [below](#fill-secret). |
| `hover` | 0 | Puts the pointer over the element and gives a menu 0.3 s to open. |
| `select` | 0 | Chooses in a `<select>` by one of `label`, `value` and `index` (from 0); an array chooses several. `output.selected` says what is chosen then, `output.options` which options there are when the asked one is not. |
| `upload` | 0 | Gives a file field, or the button that opens one, up to 10 `files`. See [which files](#uploads) below. |
| `drag` | 0 | Drags the element `from` onto the element `to`: a selector, or an object with `find` or `ref`. |
| `tab` | 0 | `do`: `list`, `switch` or `close`, with the tab's number in `index`. After a switch the steps, the final screenshot and the page fields are that tab's. |
| `back` | 0 | Goes back one page. Fails when there is none. |
| `offline` | 0 | Cut the network, or give it back with `offline: false`. See [below](#simulating-the-network-mocks-and-offline). |
| `screenshot` | 0 | Writes `<label>.png` (default `step-<index>.png`) into the per-call artefacts dir; a name already used in the call gets `-2`, `-3`, and so on. |
| `act` | ~1 LLM call | Stagehand-resolved natural-language action. Forces the engine to Stagehand for the whole session. Needs the optional component (`pixelcheck install agent`). |
| `note` | ~$0.005 | One vision call against the current page. Works on either engine. |

Returns an `ActResult` (see [docs/schemas/act-result.schema.json](./docs/schemas/act-result.schema.json)) with `engine` (`"playwright"` | `"stagehand"`), `steps[]` (each with `status`, `duration_ms`, `cost_usd`, optional `screenshot` / `note` / `output` / `error`, and `navigated_to` when the page's address changed), final `dom` / `console` / `screenshot`, and total `cost_usd`. Failure semantics: `stop_on_error: true` (default) skips remaining steps after the first failure (recorded as `status: "skipped"`); `false` runs them all and the top-level `status` is `"error"` if any failed. Artefacts land under `$AUDIT_ACTS_DIR` or `~/.pixelcheck/acts/<UTC-iso>-<rand6>/`. See [ADR-012](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-012-act-primitive.md) for design rationale.

<a id="act-elements"></a>**Which element.** A step names the element it works on in one of three ways:

```jsonc
{ "type": "click", "selector": "button[type=submit]" }                    // CSS, or any other Playwright selector
{ "type": "click", "find": { "role": "button", "name": "Save" } }         // what it is, and what it is called
{ "type": "click", "ref": "e8" }                                          // its number in the list of `see` with `refs: true`, in a session
{ "type": "drag", "from": { "ref": "e12" }, "to": { "find": { "role": "region", "name": "Done" } } }
```

- `find` and `ref` also reach into frames and open shadow roots.
- **`find` works on one element, or on none.** The `name` can be a part of the whole one, in upper or lower case; an element with exactly that name goes before those that only have it in theirs. When several fit, nothing is done, and `output.controls` lists them with their numbers. When none does, it waits up to 5 seconds (or `timeout_ms`), and then lists those closest to it.
- **A number is good for the page it was given for.** When the element was removed or drawn again, or another page is open, the step fails within a second with `error_code: "ref_stale"`, and nothing is done. Ask `see` for new numbers.
- A click that something else on the page lies over, such as a cookie banner, fails with `error_code: "covered"`, and the error says what it is.
- A checkbox, radio button or switch that the page draws itself, over a hidden one, is clicked on its label with `find` and `ref`, as a person would.
- In a session with `sites`, what is in a frame of another site can be seen, and not used.
- A [saved test](#save-test) has neither numbers nor the way they were found: it finds each element by its role and name, or as Playwright's recorder would.

**Dialogs.** An `alert`, `confirm` or `prompt` the page opens is dismissed, as if the visitor pressed Cancel, and the step says so. To press OK, put `"on_dialog": "accept"` on the step that opens it, with `"prompt_text"` for what to enter in a prompt. It holds for that step only. `output.dialogs` lists what each dialog said and how it was answered.

**New tabs and downloads.** A step that opens a tab names it in `output.opened_tabs`; the steps after it go on in the tab they were in, until a `tab` step switches. A step that starts a download names the file in `output.downloads`. PixelCheck does not save it. A page that goes to a download, or to an address that answers 204 No Content, before it has loaded is shown as it was then, and `output.warning` says so.

<a id="uploads"></a>**Uploads.** What to upload is often decided by an AI that has just read a web page, and a page can ask for any file. So only files inside the folder the MCP server was started in can be uploaded, wherever a link leads, and none that usually holds passwords or keys (`.env*`, `*.pem`, `*.key`, `id_*` SSH keys, `.npmrc`, `.netrc`, keychains, anything in `.git`, `.ssh`, `.aws` or `.gnupg`). A file is at most 50 MB. Your home folder, or one above it, does not count as a project; set `PIXELCHECK_UPLOAD_DIR` when the server starts there, or to allow another folder. When one file is refused, none is sent.

A step that ran out of time after it was sent to the page (a `click`, `fill`, `press`, `select`, `upload` or `drag`) has `error_code: "timeout_maybe_applied"`, on the step and on the result: the page was too busy to confirm it, and it may have taken effect. Look at the page before you repeat it, or an order can be placed twice.

After a step that acts on the page (`click`, `fill`, `fill_secret`, `press`, `select`, `upload`, `drag`, `back`, `offline`, `act`, or a `tab` step that switches or closes), the page gets up to 3 seconds to settle before it is captured (the final capture, or a `screenshot` or `note` step that comes next), so the reply shows what the step led to and not a "Processing…" on the way. A page still busy then is captured as it is, with `may_still_be_loading: true`. Pass `wait_for` to turn these waits off.

<a id="save-test"></a>**Save the steps as a test.** With `save_test`, a call in which every step worked also writes them to your project as a Playwright test, to be run with [`pixelcheck test`](#running-tests), `run_tests` or your own Playwright:

```jsonc
// MCP tools/call arguments
{
  "url": "http://localhost:3000/login",
  "steps": [ /* fill, fill, click */ ],
  "save_test": { "file": "tests/e2e/login.spec.ts", "name": "sign in works" }   // "overwrite": true replaces a file
}
```

```ts
import { test, expect } from "@playwright/test";

// Set before running: TEST_PASSWORD
test("sign in works", async ({ page }) => {
  await page.goto("http://localhost:3000/login");
  await page.locator("#email").fill("qa@example.com");
  await page.locator("#password").fill(process.env.TEST_PASSWORD ?? "");
  await page.locator("#submit").click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
});
```

- The test repeats every step, answers dialogs and requests (`mocks`) as the call did, and ends with two checks: the address, and the main heading. Add the ones that matter to you.
- **Secrets are not in the file.** What was typed into a password, code, card or token field, a card number, a token in an address, and any value that is also a secret in your environment or `.env` files is read from an environment variable. The reply lists them. When one would be somewhere no variable can go, such as the test's name, no file is written.
- A natural-language `act` or a `note` step cannot be repeated by code. It becomes a comment, and the test is marked `test.fixme`: it is not run until you finish it.
- The file has to be in the folder the MCP server was started in and end in `.spec.ts` or `.test.ts`. A file that is there is kept unless you pass `overwrite`.
- A test starts in an empty browser. So a call in a `session` has to pass `url`, or begin with a `goto` step, and sign in itself.

#### `session` — keep the browser open between calls

Without `session`, each `see` and `act` call opens a browser and closes it again. Give both calls the same name, and the second goes on where the first stopped: same page, same tabs, still signed in.

```jsonc
// act: opens the session, then signs in
{ "session": "shop", "url": "http://localhost:3000/login", "steps": [ /* fill, fill, click */ ] }
// see: no url, so it looks at the page as it is now, without loading it again
{ "session": "shop" }
// see: another page in the same browser
{ "session": "shop", "url": "http://localhost:3000/orders" }
```

The tool `session` lists the open ones, closes them, deletes a saved profile, and exports what was seen (both below):

```jsonc
// MCP tools/call arguments
{
  "action": "close",                    // or "list"
  "session": "shop"                     // leave it out for all of them
}
{ "action": "forget", "profile": "shop-test" }
```

- **Name**: up to 32 characters: `a` to `z`, digits, `-` and `_`.
- **Fixed when it opens**: `browser`, `persona`, `locale`, `timezone`, `profile`, `sites` and `headless` (`true` unless you pass `false`). A later call may leave them out or repeat them; with another value it is refused, since a page read in the wrong language looks like a finding. Use another session name for that. The viewport can change with every call.
- **One call at a time**: a second call waits for the first, up to 30 seconds, then fails with `session_busy`.
- **How long it lasts**: until you close it, until it was unused for 30 minutes (`PIXELCHECK_SESSION_IDLE_MINUTES`), or until the MCP server stops. Then its cookies and sign-ins are deleted, unless it has a `profile`. No browser stays when the server or its client is killed; that is tested on macOS and Linux, not on Windows.
- **How many**: 3 for one server (`PIXELCHECK_MAX_SESSIONS`), 6 on the machine, 10 tabs in each. When the machine is full, the session that was unused the longest is closed, if that is more than 5 minutes; otherwise the call fails with `session_limit` and lists those in use.
- **Not in a session**: natural-language `act` steps, which need a browser of their own (`note` steps work), and the result cache.
- A reply that has something to say about the session ends with a line that starts with a code: `session_lost` (the browser crashed or was closed, so its tabs and sign-ins are gone; a call with a `url` opens a new one), `session_idle_closed`, `session_evicted`, `call_cancelled` (the last call was stopped in the middle of a step, which may have taken effect), `tab_replaced` (the page did not answer in two calls in a row, or crashed), `tab_closed` or `tab_limit`; those of `profile` and `sites` are below.
- Console errors and page diagnostics are those of the call, not of the whole session.

**Stay signed in after the browser has closed.** With `profile`, the session's cookies and localStorage are saved under that name, and a later session with the same `profile` is still signed in, also after a restart:

```jsonc
{ "session": "shop", "profile": "shop-test", "sites": ["shop.example.com"], "url": "https://shop.example.com/login", "steps": [ /* fill, fill, click */ ] }
```

- **Use test accounts only.** The profile is a folder, `~/.pixelcheck/profiles/<name>/`, that only you can read (mode `0700`). It is not encrypted: whoever can read it can use its sign-ins, so leave `~/.pixelcheck` out of backups and cloud sync. The password you type is not stored.
- **When it is saved**: the browser writes a new cookie up to 30 seconds after it was set, and localStorage up to a minute after, longer when a page stores much. A reply says `login_not_saved_yet` with the seconds that are left, and a later one `login_saved`. A browser that crashes before that loses the change. Closing the session saves everything at once; `login_not_saved` says that the browser had to be killed instead.
- **What is not saved**: cookies without an expiry date (a reply that finds such cookies says `login_not_kept`) and sessionStorage. A site that signs in with these asks again.
- **Install the full browser first** if you will want a window (`headless: false`, or `handoff` below): `pixelcheck install --headed`. It and the smaller browser that PixelCheck comes with do not read each other's cookies (seen on macOS). Once it is installed, every session with a `profile` uses it, with a window or without, and sign-ins saved before that can be gone.
- **One browser at a time**: while a session of this or another PixelCheck server uses a profile, a call that wants it fails with `profile_busy`, which names that session.
- **To delete it**: the action `forget` of the tool `session`, after closing the session that uses it.
- It needs `sites`, so that a browser with your sign-ins does not end up somewhere else.
- `see` and `act` record no video and no copy of the network traffic, in any session.

<a id="fill-secret"></a>**Passwords PixelCheck types without showing them to your agent.** You add a password once, in a terminal of your own. It goes into the password store of your system, and PixelCheck keeps only its name and the site it is for:

```bash
pixelcheck secret add shop-test --site https://test.example.com
```

- **It asks for the user name and the password**, and shows nothing of the password while you type. It takes none as an option or from a pipe, since your agent, your shell's history and other programs could read it there.
- **Where it is kept**: in the macOS keychain, in the Windows Credential Manager, or on a Linux desktop in the Secret Service (GNOME Keyring, KWallet), which needs `secret-tool` (package `libsecret-tools`). When that store cannot be used, the command fails; the password is not kept anywhere else instead. On macOS, `--keychain <file>` keeps it in a keychain file other than your own.
- **Or leave it in 1Password**: `--op op://<vault>/<item>` uses the fields `username` and `password` of that item. You confirm the site in the terminal. PixelCheck copies nothing: it keeps the reference, and asks 1Password's program `op`, which has to be installed and signed in, each time. How often you have to approve that is a setting of 1Password. Tested with a stand-in for `op` so far, not with a real account.
- **`--site`** is one address: protocol, name and port. `http://` works only for this machine.
- `pixelcheck secret list` shows names and sites. `pixelcheck secret remove <name>` deletes the password from the store too; an item in 1Password stays there. `--replace` puts a new one in the place of the old.

Your agent then fills it in by its name, with the step `fill_secret`, and is not shown the password:

```jsonc
// tool: act
{
  "session": "shop", "profile": "shop-test", "sites": ["test.example.com"], "url": "https://test.example.com/login",
  "steps": [
    { "type": "fill_secret", "selector": "#email", "secret": "shop-test", "field": "username" },
    { "type": "fill_secret", "selector": "#password", "secret": "shop-test" },
    { "type": "click", "selector": "button[type=submit]" }
  ]
}
```

From a shell the same is `pixelcheck fill <element> --secret shop-test`, with `--username` for the user name, in a browser opened with `--site` and `--profile`.

- **Only on its site.** Right before it types, PixelCheck checks the address of the page or frame the field is in: protocol, name and port have to be those of `--site`. On any other page, or when the page goes on to another one meanwhile, nothing is typed. No option changes that.
- **Only into a field for it**: a password into a password field or a field for a code, a user name into a field for a user name, an email address or a phone number.
- **Only in a `session` with a `profile`** and its `sites`, so that the sign-in is saved and the password is seldom needed.
- **It is hidden from then on**: taken out of every reply, log and file PixelCheck writes, encoded forms included, and the field is masked in screenshots, even after a click on a button that shows what was typed. A user name of fewer than 8 characters, such as `admin`, is masked in the field only.
- **Not together with** `mocks` in the same session, before or after, or while `AUDIT_REDACT_INPUTS=0` or Playwright's `DEBUG=pw:*` is set. After a password was filled in, no step finds an element on that page by the `value` of a field, or by a name that has the password in it.
- A field in a closed part of a component, which no selector reaches, is one for [your user](#handoff-and-wait_for_human--give-the-window-to-a-person).
- **What it does not protect from**: a program that runs as you can ask the store for the password, as PixelCheck does. That includes an agent with a shell. The site gets the password, so an agent that writes the code of the site, on this machine for example, can read it there. And a page that prints the password as text shows it in a screenshot. Use test accounts.

**Export what was seen, to write a document from.** After your agent has walked through a site in a session, the action `export` writes the evidence to a folder. PixelCheck gives the evidence only; your agent writes the document.

```jsonc
// tool: session
{ "action": "export", "session": "shop", "folder": "docs/evidence/shop" }
```

| File | What it is |
|---|---|
| `evidence.md` | Each page with its level, headings, links, what was done there, its screenshots and the steps they come from; what was not covered; the network calls; every step |
| `evidence.json` | The same, for programs |
| `screenshots/` | The pictures `see` and `act` took |
| `document-template.md` | A template for the document, with rules for what each level allows it to say |

PixelCheck works out the level of a page from its own record. No argument changes it:

| Level | When |
|---|---|
| `checked` | It was seen, something was done on it (a click, a fill), and a `wait_for` step after that in the same call found the result |
| `seen` | It was opened, and there is a screenshot and a summary of it |
| `tried` | It was opened, but there was an error, a CAPTCHA or a sign-in page in its place, or no screenshot with a summary was taken |
| `found` | A page links to it, and it was not opened |

Pages that are `tried` or `found` are listed as not covered, with the reason: not opened, needs a sign-in, blocked, did not work, or no evidence of its content.

- **Network calls** are listed with method, path, status and the names of the fields. Their values are not kept. A part of a path that looks like a value, such as an order number, becomes `{id}`; a plain word is kept.
- **Left out**: what was typed, passwords and tokens, the full text of the pages, and what a person did after a `handoff`. The screenshots show what the pages showed, and headings and links are the page's own words, so look through the folder before you pass it on.
- **`folder`** has to be a new one in the project the MCP server was started in. Without it, the export goes to `~/.pixelcheck/exports/`, where it stays until you delete it.
- **Every session is recorded**, in the server's memory: up to 500 calls, 2,000 links and 1,000 different network calls for each of the last 10 sessions. An export also works after the session was closed, but not after the server has stopped. Calls without a `session` are not recorded.

**Keep a session to certain sites.** With `sites`, its tabs open only these, whether the call, a link, a script, a form, a redirect or a new tab leads elsewhere. It works without a `profile` too.

- Up to 20 host names, without `https://` or a path: `shop.example.com`, `*.example.com` for `example.com` and every name under it, `localhost:3000` for one port only. Without a port, every port is meant. Include the site a sign-in goes through.
- A step that leads to another site fails, and the error names it; the tab keeps the page it had. For a new tab, or a page that tried between two calls, the reply says `site_refused`. A page of another site that the browser had already fetched ahead can open for a moment: it is closed at once, and nothing of it is in the reply.
- It decides which pages open, not what they load or send: images, scripts, frames and requests to other sites work as usual, so it does not keep a page from sending data elsewhere.

#### `handoff` and `wait_for_human` — give the window to a person

PixelCheck does not solve CAPTCHAs, and an AI should not be given a password (it can [fill in one it is not shown](#fill-secret)). Your user can do that part, in the browser the AI is using:

1. `see` or `act` opens the page with a `session` and `headless: false`.
2. `handoff` gives the window to your user, and says what to tell them.
3. `wait_for_human` is called until its `status` is no longer `with_person`.
4. `see` without a `url` shows the page they left, signed in.

Both tools take the name of the session:

```jsonc
// MCP tools/call arguments
{
  "session": "shop"
}
```

- **When it ends**: when your user presses Done in the tab "PixelCheck: press Done here", or closes that tab (`done`); when it began on a CAPTCHA or another page that stands in the way, and that page is gone (`block_page_gone`); after 15 minutes (`timed_out`). The button is in a tab of its own, so that no page can press it.
- **Waiting**: a call to `wait_for_human` answers after 45 seconds at the latest, with `with_person` and the `seconds_left`. The AI can also end its turn and ask later; the window stays your user's.
- **Meanwhile** every other call that names the session fails with `handed_over`, closing it included, and it is not closed for being unused. PixelCheck takes no screenshot and records no console, network, dialog, address or key. The page that is open when it ends is seen by the AI: have your user leave a page it should not see.
- **It needs a window.** A session without one is opened again with one if it has a `profile`: at the same address and with its cookies, but without what was typed and not sent, and without its other tabs. Without a `profile` it is refused: open it with `headless: false` instead. The window needs the full browser (`pixelcheck install --headed`) and a screen.
- **The window closes** when the AI's MCP client ends, as every session does.
- **`sites` still holds**: your user cannot leave these sites either. If a sign-in needed another one, the reply says that a site was refused, not which.
- **Tabs your user opened** are listed by a `tab` step with `do: "list"` as `opened_by: "person"`. The AI has to switch to such a tab before it can use or close it.
- If your user closes the window, the session is over: `session_lost`.
- If no `wait_for_human` call has said how the handoff ended, the reply of the next call in the session does (`handoff_over`).
- Tried with a real window on macOS only.

#### Simulating the network: `mocks` and `offline`

`see` and `act` can answer a page's requests in place of the server, so you can look at an error, a slow answer or a lost connection without touching the backend:

```jsonc
// MCP tools/call arguments
{
  "url": "http://localhost:3000/orders",
  "mocks": [
    { "url": "**/api/orders", "status": 500, "json": { "error": "boom" } },
    { "url": "**/api/slow", "delay_ms": 4000, "json": [] },
    { "url": "**/api/dead", "fail": true }
  ]
}
```

The reply ends with what happened, and `mocks` in the result holds the same:

```
Simulated: GET **/api/orders → 500 (2 times); GET **/api/dead → connection failed (1 time).
Not used: **/api/slow → 200 after 4000 ms.
```

| Field of a rule | |
|---|---|
| `url` | Required. The whole address, with wildcards as in Playwright's `page.route`: `*` is any text without a slash, `**` any text, `{a,b}` one of these. No regular expressions. `**/api/orders` does not match `/api/orders?page=2`; `**/api/orders*` does. |
| `method` | Any when left out. |
| `status`, `headers` | 200 to 599, default 200. |
| `json`, `body` or `body_file` | The content, one of the three, at most 1 MB. `body_file` is a file of the project, under the rules for [uploads](#uploads). |
| `delay_ms` | 0 to 30,000. After more than about 3 seconds the reply says `may_still_be_loading`, because the page still is. |
| `fail` | `true`: the connection fails. Not together with an answer. |

A call takes up to 20 rules, and the first one that matches a request answers it. That request does not reach the server. Every other request goes its usual way, and the network guard checks it as always. The address you open is checked before any rule, so a rule cannot open one that is blocked.

`offline: true` cuts the network once the page has loaded. In `act`, a step does it on the way, and rules stop answering too:

```jsonc
"steps": [
  { "type": "offline" },
  { "type": "click", "selector": "#save" },
  { "type": "offline", "offline": false }
]
```

- **In a session**, rules stay until a call gives others, or `"mocks": []` for none, and the browser stays offline until a call passes `offline: false`. Every reply lists the rules in use, so that you do not take made-up data for real.
- **With a saved sign-in** (`profile`), pages, scripts and style sheets always come from the site: a made-up script could read the sign-in and send it away. A rule with content for one of them is passed over, and the reply says so (`mocks.withheld`). Data (`fetch`), images and failures are simulated as in any other session.
- **In the network log** (`diagnostics`), a request that a rule answered has `mocked: true`.
- **Service workers are off while there are rules**, since they could answer from their own store. Without rules they work as usual, also offline.
- **Not simulated**: WebSockets, requests of a shared worker, and the address a redirect leads to, which the browser asks the server for. While there are rules, the browser's question whether another site allows a request (CORS preflight) is always answered with yes.
- **Only in `see` and `act`.** A call to another tool, or a scenario file, that has `mocks` or `offline` is refused: reviews and audits are about the real site. The result cache is not used either.

#### Other browsers: `browser`

`see` and `act` open pages in Chromium. With `browser: "firefox"` or `browser: "webkit"` they use Firefox, or WebKit, the engine of Safari, to find what looks or works differently there:

```jsonc
{ "url": "http://localhost:3000/checkout", "browser": "firefox" }
```

Install each once, in a terminal: `npx pixelcheck install firefox`, `npx pixelcheck install webkit`. A call never downloads one: while it is missing, the reply says so at once and names that command. `pixelcheck doctor` lists which browsers are installed.

**WebKit opens only pages on `localhost` and on hosts you name in `PIXELCHECK_ALLOW_HOSTS`**, because the network guard cannot cover it fully ([SECURITY.md](SECURITY.md)). Any other address is refused before the browser starts. A page that leads elsewhere is stopped, and the reply says so. **WebKit is not Safari on a real iPhone**: it shows what the engine does with your page, and not the phone's own controls, fonts, keyboard or video formats.

The result has the same fields as in Chromium, with `browser` added, and names the page's problems in the same words. In Firefox the network guard works as in Chromium. `mocks`, `offline`, `zoom` and `session` work too. What is different:

- **Refused, with the reason**: natural-language `act` steps, a persona's network speed (pass `network_profile: "none"`), and `profile` and `sites` of a session, so `fill_secret` as well. Leaving one of them out silently would make the result about something else than you asked for.
- **`diagnostics` has no layout shift** (`cls` is `null`), which only Chromium measures.
- **A `zoom` is drawn at the page's own size**, and `zoom.note` says so.
- **In a session**, the browser is chosen when the session opens. A service worker that a page started before can still answer in place of a rule of `mocks`.
- **A rule of `mocks` cannot answer with a redirect in WebKit**, and a call with such a rule is refused.
- **A `back` step on a tab's first page** fails as in Chromium, but WebKit loads that page again.
- **A page has no WebRTC and no WebTransport**, which would go around the network guard.
- A call can take one to two seconds longer. Firefox needs about 1 GB of memory while it is open, three times as much as Chromium.

The other tools, audits and scenarios use Chromium only, and a call that asks them for another browser is refused.

#### `extract` — schema-bound structured extraction

Hand the tool a JSON Schema describing the payload you want; get back `data` matching the shape. Without an API key the first reply holds the page's visible text with its links and controls (`page_text`; past 20,000 characters the rest is in `page_text_file`), your agent finds the data in it, and the second call checks it against your schema: see [Reviews without an API key](#reviews-without-an-api-key). With a key, one model call through Stagehand reads the page instead, which needs the optional component (`pixelcheck install agent`).

```jsonc
// MCP tools/call arguments
{
  "url": "https://stripe.com/pricing",
  "schema": {
    "type": "object",
    "properties": {
      "plans": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "name":     { "type": "string" },
            "price":    { "type": "number", "description": "Monthly price in USD" },
            "features": { "type": "array",  "items": { "type": "string" } }
          },
          "required": ["name", "price"]
        }
      }
    },
    "required": ["plans"]
  },
  "instruction": "Extract every pricing plan card",   // optional — auto-synthesised from schema field names if omitted
  "selector": "main"                                   // optional — constrain to a sub-region
}
```

JSON Schema subset accepted (the converter rejects everything else with a precise error message naming the keyword and JSON path):

| Accepted | Rejected |
|---|---|
| `type: object \| array \| string \| number \| integer \| boolean \| null` | `oneOf`, `anyOf`, `allOf`, `not` |
| `type: ["string", "null"]` (nullable shorthand) | `$ref`, `patternProperties`, `dependencies` |
| `properties`, `required`, `items`, `enum`, `description`, `nullable` | `if` / `then` / `else`, `const` (use a single-element `enum` instead) |
| `additionalProperties` (accepted, ignored — `z.object` strips by default) | |
| `pattern`, `minLength`, `maxLength`, `minimum`, `maximum` (accepted, not enforced) | |

The root must be `type: "object"`. A bare `{ properties: {…} }` (no `type`) is accepted as object-shorthand.

Returns an `ExtractResult` (see [docs/schemas/extract-result.schema.json](./docs/schemas/extract-result.schema.json)) with `engine` (`"caller"` when your agent found the data, `"stagehand"` when a model did), `data` (matching your schema), `schema_used` / `instruction_used` / `selector_used` (echoed for client-side re-validation and debugging), `dom` / `console` / `screenshot`, and `cost_usd` (0 without a model; else derived from Stagehand's token counts). The `data.json` artefact is also persisted alongside the screenshot for replay. If a tight cost-guard cap trips during `recordUsage`, `status` flips to `"error"` but `data` and `cost_usd` are still surfaced (partial-success). Artefacts land under `$AUDIT_EXTRACTS_DIR` or `~/.pixelcheck/extracts/<UTC-iso>-<rand6>/`. See [ADR-013](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-013-extract-primitive.md) for design rationale.

#### `judge` — rubric-driven page critic

Score one URL against a rubric — aesthetic polish, dark-pattern risk, or any custom criteria you supply. Your agent judges, or one vision call does when there is a key: see [Reviews without an API key](#reviews-without-an-api-key). Built-in rubrics are reified data in `src/core/critics/`; the criterion ids are part of the public contract so consumers can join verdicts back to the rubric across runs.

```jsonc
// MCP tools/call arguments
{
  "url": "https://stripe.com/pricing",
  "rubrics": ["aesthetic", "dark_pattern"],          // 8 + 12 built-in criteria
  "custom_criteria": [                                // optional one-off rubric
    { "id": "pricing_clarity", "label": "Pricing clarity", "description": "Is total cost visible without scrolling?" }
  ],
  "persona": "uk-english-power-desktop",               // optional — an id from list_personas; sets viewport, locale and network speed
  "wait_for": "networkidle"
}
```

Built-in rubrics:

| Rubric | Criteria | Examples |
|---|---|---|
| `aesthetic` (8) | `visual_hierarchy`, `typography`, `alignment_grid`, `color_contrast`, `spacing_rhythm`, `polish`, `information_density`, `brand_cohesion` | Benchmarked against Stripe / Linear / Vercel / Notion |
| `dark_pattern` (12) | `forced_continuity`, `hidden_costs`, `preselected_options`, `fake_urgency`, `confirmshaming`, `obstruction`, `misdirection`, `trick_questions`, `disguised_ads`, `bait_and_switch`, `privacy_zuckering`, `nagging` | Brignull taxonomy + Norwegian Consumer Council 2018 |
| `custom` | Caller-supplied | Any one-off rubric — pricing clarity, conversion path, accessibility narrative, … |

Score direction is uniform: **higher = better**, regardless of kind. Aesthetic 10 = excellent; dark-pattern 10 = no dark pattern detected. So `overall_score` (mean of all verdict scores) is monotonic across mixed rubrics. An average hides a single bad trick: when a dark pattern scores below 5, `summary` begins with its name and score.

Returns a `JudgeResult` (see [docs/schemas/judge-result.schema.json](./docs/schemas/judge-result.schema.json)) with `rubrics`, `criteria` (every criterion a model scored; `[]` when your agent judged, since the first reply listed them, or when the call failed), `verdicts[]` (per-criterion `{ criterion_id, score, rationale, evidence }`), `findings[]` (severity-graded issues with `location`), `overall_score`, `summary`, plus the standard `dom` / `console` / `screenshot` / `cost_usd` envelope. Artefacts land under `$AUDIT_JUDGES_DIR` or `~/.pixelcheck/judges/<UTC-iso>-<rand6>/judge.json`. See [ADR-014](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-014-judge-and-compare-primitives.md) for design rationale.

#### `compare` — A/B page comparison

Run an A/B comparison of two pages against a shared rubric. Without an API key your agent scores both pages: see [Reviews without an API key](#reviews-without-an-api-key). The two modes below are for a model, with a key.

The default is **`double_blind`**: judge each side independently (parallel) with the same rubric, then run ONE synthesis vision call that sees both screenshots side-by-side with the prior judgements as context. Three vision calls total; wall-clock ≈ two calls because the judges run in parallel. This mirrors commercial UX-review practice — Nielsen Norman, Baymard Institute — where each candidate is evaluated independently before the comparison synthesis. The reason is anchoring bias: when a model is asked to score two pages in one prompt, absolute scores get pulled toward the difference between them, not the page itself.

`fast` mode collapses to a single side-by-side vision call — cheaper (~3× cheaper) but anchored. Opt in for batch comparisons (e.g. evaluating 100 competitors overnight) where the cost ratio matters more than per-call accuracy.

In `fast` mode, and in the synthesis call of `double_blind`, each side is a single image of the whole page, scaled down to fit. On a tall page, small text can be unreadable in that image. The per-side judges of `double_blind` see each page at full resolution, in slices, so keep the default for tall pages.

```jsonc
// MCP tools/call arguments
{
  "a": { "url": "https://stripe.com/pricing" },
  "b": { "url": "https://intercom.com/pricing", "viewport_width": 375, "viewport_height": 812 },
  "rubrics": ["aesthetic", "dark_pattern"],
  "mode": "double_blind"                                // default; use "fast" for cheap batches
}
```

Per-side `viewport` lets you compare e.g. desktop A vs mobile B. Either side may be a pre-captured snapshot from a prior `see` / `extract` / `judge` call (`{ "capture": { ... } }`); the tool will skip the browser for that side.

Returns a `CompareResult` (see [docs/schemas/compare-result.schema.json](./docs/schemas/compare-result.schema.json)) with `mode`, `rubrics`, `criteria` (as in `judge`), `side_a` / `side_b` (each carrying the embedded JudgeResult in double_blind mode + per-side screenshot + artefacts dir), `per_criterion[]` (`{ criterion_id, score_a, score_b, winner: "a"|"b"|"tie", rationale }`), `overall_winner` (the side that won more criteria; when the judge named the other one, `summary` says so), `summary`, and total `cost_usd`. Artefacts land under `$AUDIT_COMPARES_DIR` or `~/.pixelcheck/compares/<UTC-iso>-<rand6>/` with `a/` and `b/` subdirs and a `compare.json` sidecar.

#### `run_tests` — the project's own tests

Runs the Playwright tests of the folder the server was started in, as [`pixelcheck test`](#running-tests) does, and replies with the counts and at most ten failures. Tests that passed only when run again are counted as `flaky`, not as passed. A run without tests, without complete results, or past its time limit is an error reply, never a pass.

```jsonc
// MCP tools/call arguments; all are optional
{
  "files": ["tests/e2e/login.spec.ts"],  // files or folders of this project; add :12 for the test on line 12
  "grep": "checkout",
  "browser": "firefox",                  // or "webkit"; default: chromium, or what the project's configuration says
  "workers": 2,                          // default: the project's setting, or half the cores, at most 4
  "retries": 1,
  "timeout_ms": 600000                   // for the whole run: 10 minutes by default, 30 at most
}
```

A run that takes longer than 45 seconds [goes on as a job](#long-calls-job_status-and-job_cancel).

The reply also has the number of assertions in the test files that ran, and a note when they have fewer, or more tests left out, than at the last run. The tool can change neither a test nor a baseline image. It cannot keep an agent from doing so with its own editor: read the diff of your tests as you would any other.

Test files are your own code, and calling this tool runs them with your user's rights. The network guard of the other tools does not apply to them, in any browser, so do not add `run_tests` to the tools an agent may call without asking in a project whose tests you have not read.

Passwords, tokens and card numbers from the environment and the project's `.env` files are taken out of the reply. The report and the traces on disk keep them.

#### Long calls: `job_status` and `job_cancel`

Running the tests or auditing a site with a model can take minutes, and some clients give up on a call after one. So `run_tests`, and `audit_url`, `explore_url` and `diagnose` when a model does the work, reply after 45 seconds if they are not done, and go on:

```jsonc
{ "status": "running", "job_id": "j-9f2c4a1be07d", "tool": "run_tests", "done": 12, "total": 40, /* … */ }
```

`job_status` with that `job_id` says how far it is, and what there is so far in `partial`: the tests that passed and failed, the actions of an audit, the loads of a page. Once the call is done, `status` is `completed` or `failed` and the call's own reply follows in the same message. With `wait_ms`, up to 45,000, it waits that long for the end.

`job_cancel` stops it. It answers when the browsers are closed, or after 20 seconds, and no more model calls are made. What was done on the site by then is done.

- A call that is done within 45 seconds replies as if there were no jobs. So do `see`, `act` and the other tools, however long they take, and `audit_url`, `explore_url` and `diagnose` without an API key.
- `wait: true` in the call turns this off: there is one reply, at the end. Your client must then be willing to wait.
- **A job ends with the server that runs it.** Closing the client ends its server. The job is then `interrupted`, with what it had found, and is not run again: that could spend the money or send a form twice.
- `job_status` and `job_cancel` also work from another conversation, for as long as the record is kept: 30 days, in `~/.pixelcheck/jobs`, readable by you only. It holds what the replies hold.
- `cost_usd` has the model calls of the job that ended. The limits on spend hold for a job as for any call.

#### `list_capabilities` — self-describe

Returns what `tools/list` does not: every tool with its kind, **what it needs** (API keys, a browser, project folders), its result schema title and its **cost band per call**; plus the environment variables PixelCheck reads and the live state of the result cache. The reply is compact JSON under 10,000 characters; each tool's description and arguments are in `tools/list` and not repeated here.

```jsonc
// MCP tools/call arguments — none required
{}
```

Returns a `ListCapabilitiesResult` (see [docs/schemas/list-capabilities-result.schema.json](./docs/schemas/list-capabilities-result.schema.json)):

```jsonc
{
  "server": { "name": "pixelcheck", "version": "5.0.0" },
  "result_schema_version": "3.0.0",
  "tools": [
    {
      "name": "judge",
      "kind": "primitive",
      "cost_estimate_usd": { "typical": 0.02, "min": 0, "max": 0.06, "unit": "per_call" },
      "requires": { "api_keys": [], "optional_api_keys": ["ANTHROPIC_API_KEY"], "browser": true },
      "result_schema": "JudgeResult"
    }
    /* …one row per tool */
  ],
  "env": [
    { "name": "ANTHROPIC_API_KEY", "description": "...", "scope": "auth" }
    /* …38 more across auth / network / browser / artifacts / cache / cost_guard / reports / memory / logging */
  ],
  "cache": { "enabled": true, "ttl_ms_default": 86400000, "path": "~/.pixelcheck/result-cache.db" }
}
```

**Pure introspection.** No LLM, no browser, no probe of secret presence. Secret env vars are *named* (so you know what to set) but values are never returned. The cache file path *is* exposed because paths are not secrets — agents writing diagnostic / cleanup scripts genuinely need them. See [ADR-016](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-016-mcp-self-describe.md) for design rationale, including why `tools/list` keeps the strict-spec subset and why runtime secret-presence is deliberately not probed.

Replies leave out what an AI has no use for or has been told already, such as the folder of the call or an address that did not change; [What an MCP reply leaves out](https://github.com/xcodethink/pixelcheck/blob/main/docs/contracts/RESULT_SCHEMA.md#what-an-mcp-reply-leaves-out) lists every field, and `PIXELCHECK_REPLY=v4` brings them back. Two parallel tool calls in one server process see independent run-USD cost caps (per [ADR-009](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-009-concurrency-safety.md)) but share the persistent daily ledger.

Adding a new tool: drop a file under `src/mcp/tools/<name>.ts` exporting a `ToolDefinition`, then push it into `ALL_TOOLS` in `src/mcp/server.ts` and its name into a group in `src/mcp/tool-groups.ts`. See [ADR-010](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-010-mcp-tool-registry.md) for the registry rationale.

## Multi-Project Support

One PixelCheck install serves all your projects:

```
pixelcheck/
 |-- personas/              # 19 shared personas (used by all projects)
 |-- projects/
      |-- my-saas/          # Project A
      |    |-- config.yaml
      |    |-- scenarios/
      |-- my-mobile-web/    # Project B
      |    |-- config.yaml
      |    |-- scenarios/
      |    |-- personas/    # Optional: its own personas, added to the shared ones
      |-- my-docs-site/     # Project C
           |-- config.yaml
           |-- scenarios/
```

## Safety

- **What the network guard covers** — every MCP tool call except `run_tests`, and every page `pixelcheck run`, `explore` and `benchmark` open. Those commands open the addresses you wrote (`base_url`, `admin_url`, a scenario's `start_url`, each step's `url`, a benchmark task's URLs, `--url`), on this machine and your network too, and a page on this machine may use this machine's other local servers. No page can reach any other private address, and a page from elsewhere no other local one. What was refused is listed in the terminal and the report with the way to allow it, is not counted as a problem of the page, and makes the exit code 1. `--no-guard` turns the guard off for one run, `--guard` refuses to run without it. `runAudit` in your own program has it when you pass `netGuard: "auto"`; the library's `see`, `act`, `extract`, `judge`, `compare` and `diagnose` run without it, and so do the project's own tests, also when an agent runs them with `run_tests`. See [SECURITY.md](SECURITY.md#what-the-network-guard-covers).
- **A scenario cannot bring its own code** — a `custom` step names a file that would run on your machine. Without `--allow-custom-handlers` the file is not loaded and the step fails.
- **The MCP tools read scenario and persona files from the project only** — and from the folders that come with PixelCheck and those in `PIXELCHECK_SCENARIO_DIRS`.
- **Stripe live key protection** — refuses to start if `pk_live_` detected in environment
- **Credential redaction** — OAuth tokens, passwords, API keys, and webhook URLs are never written to reports OR to logs (two layers: well-known field names like `apiKey` / `password` / `token` / `cookie` are always censored, and concrete env-derived secret values are substring-replaced anywhere they appear, including inside log messages)
- **Computer Use guardrails** — Anthropic's prompt-injection classifier enabled by default
- **Budget cap** — starts no new audit unit once the API cost reaches your threshold; the run then exits 1 and says how many units did not run
- **Private addresses refused** — private networks and cloud metadata endpoints are blocked by default. A page on this machine opens at `localhost`, `127.0.0.1` or `[::1]`, or at a `*.localhost` name given with its port in `PIXELCHECK_ALLOW_HOSTS`; other spellings of this machine (`0.0.0.0`, `[::ffff:127.0.0.1]`, and the addresses of its own network interfaces, such as its LAN address or a global IPv6 address) are refused under every setting. Set `PIXELCHECK_ALLOW_PRIVATE=1` in the MCP server's environment and restart it to open private network pages (it does not open this machine), or `PIXELCHECK_ALLOW_HOSTS` to allow only named hosts; metadata endpoints stay blocked, and a link-local address (169.254.0.0/16), where clouds run internal services, opens only when `PIXELCHECK_ALLOW_HOSTS` names it. `PIXELCHECK_BLOCK_LOOPBACK=1` refuses this machine's addresses as well.
- **Network guard** — the check covers what the page does, not only the URL the tool is given. A host name is judged by the addresses it resolves to, so a public-looking name that points at a private address is refused. Inside an MCP tool call, the browser sends every request through a proxy in the PixelCheck process (127.0.0.1 only, a random port and a password made up for that browser), which connects only to addresses that pass the same check: a redirect, iframe, image, `fetch`, WebSocket or Service Worker request to a private or metadata address is refused, and the reply lists what was refused. A page on this machine can reach the machine's local servers; a page from anywhere else cannot. A navigation that comes back to this machine from elsewhere, such as a sign-in callback, gets through only to the scheme and port of the local page the tool was asked to open. When the guard refuses the page itself (the URL redirects to a refused address), the call fails and names the refused origin. The proxy forwards through `HTTPS_PROXY` / `HTTP_PROXY` (honouring `NO_PROXY`) when set, asking it for a tunnel to the address it checked rather than the name, so that proxy cannot look the name up again and reach a private address (`PIXELCHECK_UPSTREAM_RESOLVES=1` hands it names instead). It can be an `http://` or a `socks5://` proxy, with a login in its address if it asks for one; with any other kind, and with a proxy that cannot be reached, pages elsewhere fail with an error that names it while pages on this machine still open. A proxy set only in the operating system's network settings is not used for tool calls, unless `PIXELCHECK_USE_SYSTEM_PROXY=1` says so on macOS or Windows; a proxy chosen by a PAC file cannot be used.
- **Page text is fenced** — in the MCP replies of `see`, `act`, `extract`, `judge`, `compare`, `diagnose` and `run_tests`, each string the page wrote (title, headings, summary, text excerpt, console messages and their locations, popups, cookie names and storage keys, the page's words quoted in an error) and what a model wrote about the page (notes, verdicts, findings) is wrapped as `<<<UNTRUSTED:token from origin>>>…<<<END:token>>>`, with a new random token per reply, so the model can tell what the page said from what PixelCheck says. A caller that compares such a string exactly must strip the fence first; see [the result contract](https://github.com/xcodethink/pixelcheck/blob/main/docs/contracts/RESULT_SCHEMA.md#page-text-in-mcp-replies-is-fenced). `url_final`, request URLs, popup addresses and `extract`'s `data` stay unfenced so they can be used as they are. It helps a model treat page text as data; it does not stop one that follows it anyway.

## Environment variables

The ones you are most likely to set. Logging, the cost guard, the result cache and artifact retention have their own tables below.

| Variable | Default | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | unset | Key for audits, `calibrate_critic`, and the `act` and `note` steps of `act`. Everything else works without it. With it, a model instead of your agent does `judge`, `compare`, `diagnose`, `extract`, and `see` with a `goal`. |
| `PIXELCHECK_JUDGE_BY` | unset | Who does those five: `caller`, the AI that calls the tool, at no cost, or `model`. Unset, it is a model when `ANTHROPIC_API_KEY` is set and the caller when it is not. A call's `judge_by` argument wins over it. |
| `PIXELCHECK_HOME` | `~/.pixelcheck` | Folder for PixelCheck's own files: caches, the cost ledger, per-call artifacts and notices. |
| `PIXELCHECK_DIAGNOSTICS` | `summary` | `full` puts all page diagnostics in the replies of `see` and `act`, in place of a one-line summary and the path of a file. A call's `diagnostics` argument wins over it. |
| `PIXELCHECK_TOOLS` | `all` | The groups of tools the MCP server offers, such as `core,test`. See [Fewer tools](#fewer-tools). |
| `PIXELCHECK_REPLY` | unset | `v4` makes MCP replies have every field they had in 4.0, page diagnostics included, for scripts that read them. It goes away in 6.0. |
| `PIXELCHECK_INLINE_IMAGE` | unset | `1` puts the screenshot in the replies of `see` and `act` as an image. A call's `inline_image` argument wins over it. |
| `PIXELCHECK_MAX_SESSIONS` | `3` | How many browser sessions one MCP server keeps open at once. All servers on the machine together keep at most 6, or this number when it is higher. |
| `PIXELCHECK_SESSION_IDLE_MINUTES` | `30` | Minutes without a call after which a session is closed. |
| `PIXELCHECK_UPLOAD_DIR` | the folder the server was started in | Folder whose files an `upload` step of `act` may give to a page, and a rule in `mocks` may answer with. A project's `.env` cannot set it. |
| `PIXELCHECK_ALLOW_PRIVATE` | unset | `1` lets the tools open private network addresses, but not this machine or link-local addresses (169.254.0.0/16, fe80::/10). `localhost`, `127.0.0.1` and `[::1]` open without it; `0.0.0.0` and this machine's own network addresses stay refused, and a page from another site still cannot reach this machine's servers. Restart the MCP server after changing it. |
| `PIXELCHECK_ALLOW_HOSTS` | unset | Hosts the tools may open, and pages may reach (in MCP tool calls and in `run`, `explore` and `benchmark`), even when they are private: a comma-separated list of `host` or `host:port`, such as `staging.internal, 10.0.0.5:8080`. A link-local address opens only when an entry names the address itself. An entry for this machine needs its port (`localhost:8080`, `app.localhost:3000`). Over plain http and `ws` it does not open that port to pages from elsewhere; an `https` or `wss` port it names takes a connection from any page, because the guard cannot read inside TLS. An entry that is none of these is ignored, and a refusal names it. An entry for a name allows it at any private address the name resolves to, now or later, so name only hosts you control. Cloud metadata endpoints stay blocked. Restart the MCP server after changing it. WebKit opens only pages of these hosts and of `localhost`. |
| `PIXELCHECK_BLOCK_LOOPBACK` | unset | `1` refuses `localhost`, `127.0.0.1`, `[::1]` and every other address of this machine, whatever else is set. Restart the MCP server after changing it. |
| `PIXELCHECK_UPSTREAM_RESOLVES` | unset | `1` hands the proxy in `HTTPS_PROXY` / `HTTP_PROXY` the host name, for a proxy that must look names up itself (internal names this machine cannot resolve, or a proxy that tunnels only to names). Without it, the network guard sends that proxy only the address it checked. With it, the proxy must refuse private and local addresses itself. Restart the MCP server after changing it. |
| `PIXELCHECK_USE_SYSTEM_PROXY` | unset | `1` sends pages through the proxy of the macOS or Windows network settings when no proxy variable is set, in MCP tool calls and in guarded runs, and reaches directly the hosts those settings except. The settings are read when a browser starts. When they choose the proxy with a PAC file or automatic discovery, or name a kind of proxy the network guard cannot use, pages elsewhere fail with an error that says so. A login saved in the settings is not read. Restart the MCP server after changing it. |
| `PIXELCHECK_SCENARIO_DIRS` | unset | Folders outside the project that `scenarios_dir` and `personas_dir` of the MCP tools may name, separated as in `PATH` (`:`, on Windows `;`). Restart the MCP server after changing it. |
| `PIXELCHECK_SKIP_BROWSER_DOWNLOAD` | unset | `1` skips the browser download at install time (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` works too); `pixelcheck install` fetches it later. |
| `PIXELCHECK_STEALTH` | unset | `1` makes audits (`audit_url`, `explore_url`, `pixelcheck run`) hide that the browser is automated: Chromium's automation flag is turned off, and a script sets `navigator.webdriver` to false, adds plugins, reports a different WebGL vendor, changes one pixel of each canvas export and offsets audio output. Off by default, since the script changes what the page draws. The persona's user agent, viewport, touch, locale and time zone apply either way. Restart the MCP server after changing it. |
| `PIXELCHECK_LLM_TIMEOUT_MS` | `120000` | Time limit for one model request. |
| `PIXELCHECK_STAGEHAND_INIT_TIMEOUT_MS` | `60000` | Time limit for starting the browser agent that `act` steps, `extract` and audits use. |
| `PIXELCHECK_UNIT_DEADLINE_MS` | `600000` | Time limit for one persona × scenario unit of an audit. |
| `PIXELCHECK_MAX_RETRIES` | each step's `retry` | Retries for every audit scenario step, overriding the step's own `retry`. |

## Logging

Internal events use a structured logger (pino). Output goes to **stderr**, so stdout stays clean for CLI results and the MCP stdio protocol. By default the format is human-readable when stderr is a TTY and JSON otherwise.

| Env var | Values | Default | Effect |
|---|---|---|---|
| `LOG_LEVEL` | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent` | `info` | Minimum log level |
| `LOG_PRETTY` | `1`, `true`, `0`, `false`, `auto` | `auto` | Force pretty-print or JSON; `auto` decides by TTY |
| `LOG_FILE` | `/path/to.log` | unset | Additionally tee logs to a file |

Examples:

```sh
# CI / piped: JSON to stderr automatically (no TTY)
pixelcheck run --project projects/my-app 2> audit.log

# Force JSON even in a terminal
LOG_PRETTY=0 pixelcheck run --project projects/my-app

# Verbose debugging
LOG_LEVEL=debug pixelcheck run --project projects/my-app
```

## Cost Guard

A process-wide spend cap protects against runaway LLM bills. Every Anthropic API call is tracked against two limits:

- **Per-run** — single audit / MCP tool invocation. Reset at run start.
- **Per-day** — UTC-day total persisted across processes in a JSON ledger (default `~/.pixelcheck/cost-ledger.json`, override via `AUDIT_COST_LEDGER_PATH`).

Once a cap is reached, the next model call throws `BudgetExceededError` before it is sent. The call that reached it is recorded and its result delivered, so spend can end past the cap by the cost of that one call. Calls running at the same time cannot pass a cap together: each holds the most it can cost while it runs. For the daily cap this holds across processes, through `cost-ledger.held.json` next to the ledger. A call that was cut off because its process was killed counts as spent, at the most it can have cost. The ledger auto-prunes entries older than 30 days.

| Env var | Default | Effect |
|---|---|---|
| `AUDIT_COST_MAX_RUN_USD` | `5` | Max USD per audit run / MCP tool call |
| `AUDIT_COST_MAX_RUN_TOKENS` | `10000000` | Max input+output tokens per run |
| `AUDIT_COST_MAX_DAILY_USD` | `50` | Max USD per UTC day across all runs |
| `AUDIT_COST_MAX_DAILY_TOKENS` | `100000000` | Max input+output tokens per UTC day |
| `AUDIT_COST_LEDGER_PATH` | `~/.pixelcheck/cost-ledger.json` | Path to the persistent daily ledger |
| `AUDIT_COST_GUARD_DISABLED` | unset | `1` / `true` to bypass entirely (CI / tests) |

The cost guard layers over (and is independent of) the runner's `budget_usd` cap, which only stops the runner from scheduling new units. The cost guard catches direct MCP tool calls, computer-use loops, and instruction mutations that the unit scheduler doesn't see.

Inspect the current state via the snapshot included in the `run started` log line, or:

```sh
LOG_LEVEL=debug pixelcheck run --project projects/my-app
# emits one "llm usage recorded" debug line per Anthropic call with running totals
```

## Concurrency Safety

PixelCheck is safe to run from multiple processes at once — two parallel `pixelcheck` terminals, an MCP server fielding two `audit_url` calls in parallel, or a CLI run alongside an MCP-served call. Specifically:

- **Cost ledger** (`cost-ledger.json`): protected by a cross-process advisory lockfile (`<ledger>.lock`). Concurrent recorders never lose updates.
- **Per-run cost counters**: each MCP tool dispatch and each `runAudit` call gets its own `AsyncLocalStorage` scope, so two parallel calls have independent run-USD caps. The persistent daily ledger is still shared.
- **Memory DB** (`memory.db`): `record(fact)` uses one atomic `INSERT … ON CONFLICT DO UPDATE`. No SELECT-then-write race.
- **Visual diff baselines**: first-run bootstrap copies to a `.tmp` path then `linkSync`s into place. Two parallel first-runs both succeed; the first writer wins.

If a process crashes while holding the cost-ledger lock, the lock auto-recovers after 30 seconds (or sooner if the holder pid is no longer alive). See [ADR-009](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-009-concurrency-safety.md) for design.

### SQLite stores share a unified migration runner

PixelCheck uses four local SQLite files (`history.db` / `memory.db` / `plan-cache.db` / `result-cache.db`). They all open through `src/core/db-migrate.ts > openManagedDatabase()`, which handles the parent-directory creation, `busy_timeout` pragma, file-locked WAL transition, and a `PRAGMA user_version`-driven migration walk in one place. Each migration runs in its own `BEGIN IMMEDIATE` / `COMMIT` block so a SQL failure rolls every CREATE / ALTER / INSERT in that step back atomically — partial schema is impossible. Older binaries opening newer DBs fail loudly with `MigrationVersionError` instead of running broken queries against missing columns. The three caches (`result-cache.db`, `plan-cache.db`, `memory.db`) then run without their file and log a warning naming it, and move a file that is not a readable database aside to `<file>.corrupt-<time>`; a `history.db` that cannot be read stops `history`, `trends`, `diff` and `get_last_report` with an error that names it. See [ADR-026](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-026-unified-db-migrations.md) for design.

## Result Cache

A persistent local cache memoises successful results so repeated identical calls return instantly with `cost_usd = 0`. Only results with `status: "ok"` are stored; a failure such as a missing API key is never cached. AI agents can plan more aggressively without burning fresh vision tokens on every tool call.

**Cached primitives:**

| Primitive | Cached | Notes |
|---|---|---|
| `judge`   | ✅ | Same URL + rubrics + custom criteria + persona/model → same verdict. |
| `extract` | ✅ | Same URL + schema + instruction + selector + persona/model → same `data`. |
| `see`     | ✅ when `goal` is set | Without a goal there is no LLM cost — caching a snapshot would risk staleness. Not with `mocks` or `offline`. |
| `act`     | ❌ | State-changing semantics; always runs fresh. |
| `compare` | Transparent | Its two per-side `judge` calls hit cache automatically; the synthesis call is not separately cached. |
| `diagnose` | ✅ | Same URL + wait + persona/viewport + models + visual rubrics → same diagnosis. |

**A hit shows the page as it was.** The cache key is the address and the options, not the page's content. A result served from the cache has the title, page summary, screenshot path and scores of the page as it was `cache.age_ms` ago; a change made to the page since then is not seen. Over MCP such a reply starts with its `cache` field (`"hit": true`, `age_ms`). Pass `cache: false` or `cache_bust: true` to look at the page now.

**Local pages are not cached by default.** A page on `localhost`, a `*.localhost` name, a loopback address, a private network address (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, IPv6 unique local) or a link-local address is usually a development server: it changes between calls, and the same address (`localhost:3000`) serves whichever project is running. Calls for these addresses go to the page every time unless they pass `cache: true`.

**Hit/miss semantics:** every cache-aware result carries an optional `cache?: { hit, age_ms, key, cost_saved_usd? }` field. On hit the result's own `cost_usd` is **zeroed** and the original cost moves to `cache.cost_saved_usd` — so callers summing nested costs (e.g. `compare`) do not double-count cached work.

**Configuration:**

| Env var | Default | Effect |
|---|---|---|
| `AUDIT_RESULT_CACHE_PATH` | `~/.pixelcheck/result-cache.db` | SQLite path; isolate per environment |
| `AUDIT_RESULT_CACHE_TTL_MS` | `86400000` (24h) | Entries older than this are misses + pruned |
| `AUDIT_RESULT_CACHE_DISABLED` | unset | `1` / `true` to bypass entirely (read = miss, write = no-op) |
| `AUDIT_RESULT_CACHE_MAX_ROWS` | `10000` | LRU cap; oldest `last_used_at` rows evicted past this. `0` disables. |
| `AUDIT_RESULT_CACHE_MAX_DISK_MB` | `500` | LRU cap by the space the entries use in the database; same eviction order. `0` disables. |

**Per-call overrides.** The MCP arguments on `see`, `extract`, `judge` and `diagnose` are snake_case; `act` and `compare` have none. In library calls the same options are `cache`, `cacheBust` and `cacheTtlMs`.

- `cache: false` — skip read and write for this one call.
- `cache: true` — cache this call even for a local page (see above). For a public page it is the default.
- `cache_bust: true` — skip read but persist the new result so subsequent identical calls hit cache.
- `cache_ttl_ms: number` — override the TTL for this call.

**Version invalidation:** entries written by another PixelCheck version, or under another `RESULT_SCHEMA_VERSION`, are treated as misses and removed at the next prune. So every upgrade starts with an empty cache.

**A cache file that cannot be used.** When the cache file cannot be opened or read (another process holds a lock on it for more than 250 ms, or a newer PixelCheck wrote it), the call runs without the cache and a warning in the log names the file. A file that is not a readable SQLite database, or whose contents are damaged, is renamed to `<file>.corrupt-<time>` and a new cache is started; delete the old copy once you no longer need it.

See [ADR-015](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-015-result-cache.md) for design.

## Artifact retention

Each MCP primitive call (`see` / `act` / `extract` / `judge` / `compare` / `diagnose`) writes a per-call subdirectory under `~/.pixelcheck/<kind>/` containing screenshots, DOM dumps, payload JSON, and the LLM response. Long-running MCP servers can accumulate gigabytes over a month. PixelCheck enforces a 30-day retention window by default and prunes lazily.

Prune deletes only the call directories PixelCheck made, whose names have the form `<UTC time>-<6 hex>` (for example `2026-12-21T07-37-26-123Z-a1b2c3`), or 16 hex characters in `audits` and `judgements`, or `j-` and 12 in `jobs`. Anything else in the folder is left alone, whatever its age. Still, give each `AUDIT_<KIND>_DIR` a folder of its own: a deleted call directory is gone for good, not moved to the trash.

`diagnose` writes to `~/.pixelcheck/diagnoses/` (`$AUDIT_DIAGNOSE_DIR`). `audit_url` and `explore_url` write their reports to `./reports/mcp/` and `./reports/mcp-explore/` in the server's working directory, like a CLI run; prune does not touch them.

```bash
pixelcheck prune          # explicit cleanup; prints summary, exit 1 on errors
```

The MCP server runs the same prune at most once per 24 hours on startup
(`prune-stamp.json` records the last run; subsequent connects within the
window skip prune entirely).

| Env var | Default | Effect |
|---|---|---|
| `AUDIT_SEES_RETENTION_DAYS` | 30 | Retention window for `see` artifacts; `0` disables |
| `AUDIT_ACTS_RETENTION_DAYS` | 30 | Same, for `act` |
| `AUDIT_EXTRACTS_RETENTION_DAYS` | 30 | Same, for `extract` |
| `AUDIT_JUDGES_RETENTION_DAYS` | 30 | Same, for `judge` |
| `AUDIT_COMPARES_RETENTION_DAYS` | 30 | Same, for `compare` |
| `AUDIT_DIAGNOSE_RETENTION_DAYS` | 30 | Same, for `diagnose` (its directory is `~/.pixelcheck/diagnoses`) |
| `AUDIT_JUDGEMENTS_RETENTION_DAYS` | 30 | Same, for the material of reviews your agent does (its directory is `~/.pixelcheck/judgements`) |
| `AUDIT_AUDITS_RETENTION_DAYS` | 30 | Same, for the steps of audits your agent does (its directory is `~/.pixelcheck/audits`); the reports are not pruned |
| `AUDIT_JOBS_RETENTION_DAYS` | 30 | Same, for the records of [long calls](#long-calls-job_status-and-job_cancel) (its directory is `~/.pixelcheck/jobs`) |
| `AUDIT_<KIND>_DIR` | `~/.pixelcheck/<kind>` | Custom storage dir per kind; for `diagnose` it is `AUDIT_DIAGNOSE_DIR` |

Setting a retention to `0` means **infinite retention** (skip prune for that kind), matching how every Linux retention tool behaves. To bulk-delete a kind, use `rm -rf ~/.pixelcheck/<kind>` directly.

## Built With

- [Playwright](https://playwright.dev/) — browser automation
- [Stagehand 3.x](https://github.com/browserbase/stagehand) — AI-driven semantic browser control (optional, `pixelcheck install agent`)
- [Claude](https://anthropic.com/claude) (Vision + Computer Use) — visual evaluation and pixel-level review
- [axe-core](https://github.com/dequelabs/axe-core) — WCAG accessibility auditing
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) — local audit history and trend tracking

## Test Coverage

Run with measurement:

```bash
npm run test:coverage          # writes ./coverage/index.html
npm run test:coverage:check    # CI gate — fails on regression below thresholds
```

Coverage is enforced via `vitest.config.ts > coverage.thresholds` (provider `v8`). Entry-points (`cli.ts`, `index.ts`, `mcp/server.ts`) and pure-type contracts (`core/types.ts`, `core/result-schema.ts`) are excluded — they are tested through consumers (CLI smoke + MCP `tools/list` handshake + schema round-trip tests). Counting them would dilute the signal.

The threshold floor sits at or below the current global baseline so the gate catches regression but doesn't block the build. Each new test PR ratchets the floor up after pushing it. Per-module coverage is visible in the text-table report or `coverage/index.html`. See [docs/decisions/ADR-017-coverage-tooling-and-m1-2-phase-1.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-017-coverage-tooling-and-m1-2-phase-1.md) for the phase plan.

## Performance regression gate

Hot-path benchmarks live in `tests/perf.bench.ts` and run separately from the test suite (vitest's `*.bench.ts` discovery is independent from `*.test.ts`, so `npm test` stays fast). 9 benchmarks cover the report rendering + aggregation paths most likely to regress when someone refactors a template or adds an O(N²) loop:

- `renderPdfHtml` / `renderTrendsHtml` / `renderDiffMarkdown` / `renderDiffHtml`
- `renderJunitXml` / `renderSarif`
- `summarizeWcag` / `computeSummary` / `t() i18n lookup`

```bash
npm run bench          # measure (writes docs/perf-current.json)
npm run bench:check    # compare to docs/perf-baseline.json — exit 1 on regression > 50%
npm run bench:update   # bake current as new baseline (after intentional perf changes)
```

The default 50% tolerance is calibrated against measured run-to-run variance (8–53% on quiet hardware). Stricter local checks via `--tolerance 0.30`. Initial baseline was recorded as **min-of-5 consecutive runs** so regressions register as "slower than we've ever been" — robust to noise above the floor. See [ADR-025](https://github.com/xcodethink/pixelcheck/blob/main/docs/decisions/ADR-025-performance-regression-suite.md) for the full design.

## Stability Commitment

Starting **v1.0.0**, the following surfaces are stable per
[Semantic Versioning](https://semver.org/):

- **CLI** — flags, subcommands, exit codes, env var names
- **Config schema** — `config.yaml` / `personas/*.yaml` / `scenarios/*.yaml`
- **Result Schema** — the contract version in `RESULT_SCHEMA_VERSION` and the published JSON Schemas in `docs/schemas/`
- **MCP tools** — their names, arguments and replies
- **Library** — everything the package exports by name

Breaking changes only land in **major version bumps** (v2.0, v3.0, ...). Minor
and patch releases are guaranteed backward-compatible. Deprecation cycle is
documented in [docs/DEPRECATION-POLICY.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/DEPRECATION-POLICY.md).

Upgrading from an earlier major version? See [MIGRATION.md](https://github.com/xcodethink/pixelcheck/blob/main/MIGRATION.md).

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](https://github.com/xcodethink/pixelcheck/blob/main/CONTRIBUTING.md) for the
full developer guide (dev setup, commit conventions, PR process, ADR
practice, branch protection).

We adopt the [Contributor Covenant 2.1](https://github.com/xcodethink/pixelcheck/blob/main/CODE_OF_CONDUCT.md) as our
community Code of Conduct.

Areas where help is especially appreciated:
- New personas for underrepresented regions/demographics
- Scenario templates for common app patterns (e-commerce checkout, onboarding, dashboards)
- Report format improvements
- Cost optimization strategies

For installation troubleshooting, see [docs/INSTALLATION.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/INSTALLATION.md).

## Privacy & Data Handling

`pixelcheck` runs on your machine and sends no telemetry. What it passes on:

- **To the AI that calls it**: what a tool replies, such as the summary of a
  page and its screenshot. It goes where that AI's provider processes your
  conversation.
- **To the Anthropic API**, only when a model works with your
  `ANTHROPIC_API_KEY`: pictures and text of the page, the text of the step and
  the fields of the persona. `pixelcheck run` asks once before the first such
  request (`AUDIT_AUTO_CONSENT=1` or `--auto-consent` where nobody can answer);
  the MCP server says it once in a reply.

Fields for passwords, tokens, keys and cards are masked in screenshots and
page summaries, except in the screenshots computer use works from
(`--no-redact-inputs` or `AUDIT_REDACT_INPUTS=0` turns this off). Reports and
PixelCheck's own folder are readable by you only.

[PRIVACY.md](PRIVACY.md) has the rest: every place where data is kept and for
how long, the services that single features use, GDPR and CCPA, and how to
delete data.

## Security

Found a vulnerability? Please use GitHub Security Advisories (private
disclosure) — see [SECURITY.md](SECURITY.md). Do **not** file public
issues for security reports.

## License

MIT — see [LICENSE](LICENSE) for full text.

Third-party dependencies and their licenses are documented in
[docs/THIRD_PARTY_LICENSES.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/THIRD_PARTY_LICENSES.md).

## Help & Reference

- [FAQ.md](https://github.com/xcodethink/pixelcheck/blob/main/FAQ.md) — common questions on API key and cost, scenarios and personas, reports, privacy, platforms
- [docs/TROUBLESHOOTING.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/TROUBLESHOOTING.md) — runtime errors and fixes (API + auth, audit run, browser, reports, CI, performance)
- [docs/INSTALLATION.md](https://github.com/xcodethink/pixelcheck/blob/main/docs/INSTALLATION.md) — platforms, proxies, Docker, machines without internet access
- **API reference** — generate locally with `npm run docs:api` → `docs/api/index.html` (TypeDoc, not committed)
- [docs/decisions/](https://github.com/xcodethink/pixelcheck/tree/main/docs/decisions) — Architecture Decision Records explaining design rationale

---

<p align="center">
  <strong>Your AI builds the page. Now it can see it, too.</strong>
  <br/>
  <a href="#try-it-now">Try it now</a>
</p>
