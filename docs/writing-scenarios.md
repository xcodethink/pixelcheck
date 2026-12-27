# Writing scenarios

A scenario is a YAML file in `scenarios/` that describes a goal-oriented user journey. Scenarios are **declarative**, **semantic**, and **persona-aware** — they don't hardcode selectors, they describe intent.

## Schema

```yaml
id: 01-google-oauth-signup                   # required, unique: 1 to 80 letters, digits, "-", "_" and ".", not starting with "."
name: Google OAuth Signup End-to-End         # required, human readable
priority: P0                                 # P0 | P1 | P2 | P3
goal: |                                      # required, fed to the critic for context
  Register a new account using Google OAuth, verify dashboard loads,
  and confirm a localized welcome email arrives.

applies_to:                                  # required
  personas:
    - us-english-free-mobile
    - jp-japanese-pro-desktop

scoring_dimensions:                          # canonical dimensions for the critic
  - completion
  - localization
  - visual_polish
  - trust_signals
  - time_to_value

persistent_storage: false                    # set true for extension scenarios

steps:
  - id: open-home                            # every step has a unique id
    type: visit                              # see step types below
    url: https://my-app.com/${persona.locale}
    wait_until: networkidle
```

## Step types

| Type | Purpose | Backend | Needs LLM |
|---|---|---|---|
| `visit` | Open a URL | Playwright | no |
| `act` | Natural-language action ("click signup") | Stagehand | yes |
| `extract` | Pull structured data with optional Zod schema | Stagehand | yes |
| `observe` | List actionable elements ("find submit buttons") | Stagehand | yes |
| `wait_for` | Wait for selector / text / time | Playwright | no |
| `assert_visual` | Vision critic scores screenshot | Claude vision | yes |
| `assert_dom` | Deterministic DOM check | Playwright | no |
| `assert_a11y` | Accessibility check against WCAG | axe-core | no |
| `check_email` | Wait for an email in the temp inbox | mail.tm | no |
| `screenshot` | Explicit checkpoint capture | Playwright | no |
| `computer_use` | Full Computer Use task | Computer Use API | yes |
| `custom` | TypeScript file with default-exported handler | user code | depends |

The three Stagehand steps need the optional natural-language component. Run
`npx pixelcheck install agent` once; without it, a run that contains one of
them stops before any browser opens. A `custom` step gets the component as
`ctx.stagehand` when it is installed.

## Common step fields

```yaml
- id: my-step                       # required
  type: act
  description: Optional human note
  critical: false                   # if true, fail aborts the scenario
  critical_review: false            # if true, escalate critic to Computer Use second pass
  retry: 2                          # 0..5, exponential backoff; ignored (0) for act, computer_use, custom, assert_visual with critical_review, and assert_dom with timeout
  timeout: 15000                    # in ms, on visit (default 30000), wait_for (15000) and assert_dom (none); a custom handler can read it
  fallback: computer_use            # what to do on terminal failure: computer_use | skip | fail
```

### `assert_dom`

```yaml
- id: prices
  type: assert_dom
  selector: ".price"                # alone: at least one such element is on the page
  expected:                         # optional; all that is given must hold
    visible: true                   # or false: hidden, or not on the page
    text_contains: USD              # in the first match
    count: 3                        # exactly; 0 for none
  timeout: 5000                     # optional: wait up to 5 s for all of this, then fail
```

A field that a check does not have is an error when the file is loaded, since
the check would pass without it. Put notes in `description`.

### When an `act` step fails

`act` steps also take a `selector_hint`, a CSS selector for the element:

```yaml
- id: save
  type: act
  instruction: Click Save
  selector_hint: "#save"
```

- **Another way is tried only after an error that proves nothing was done**,
  such as an element that was not found or not visible. The step then goes on
  to the hint, to a rewritten instruction, to a selector found on the page,
  and to `fallback`.
- **After any other error the action may already have happened**: a timeout, a
  navigation, a lost connection, a failed model call. The step ends, is not a
  pass, and its error starts with `timeout_maybe_applied`, also with
  `fallback: skip`. Look at the page before you run it again.
- **When Stagehand answers that it could not perform the action**, the step
  ends with that answer, or is skipped with `fallback: skip`. No other way is
  tried.
- **The hint is for clicks.** It is used when the instruction starts with
  click, tap, press, open, choose or check and asks for nothing more. For
  "Type hello into the name box" a click would do only half of it, so the hint
  is not used. "Check" ticks a checkbox and leaves one alone that is already
  ticked.

## Template substitution

These placeholders are filled in every text of a step that is used on the
page, in the mailbox, by a model or by a custom handler: URLs, instructions,
tasks, selectors, the text to wait for or expect, `exclude`, `dimensions`,
`label` and `inputs`. Names (`id`, `store_as`, `handler`), `description` and
the `schema` of `extract` are taken as written.

| Placeholder | Resolves to |
|---|---|
| `${persona.field}` | persona property by path (e.g. `${persona.locale}`, `${persona.language}`) |
| `${env.VAR_NAME}` | `process.env.VAR_NAME` |
| `${stripe.card_number}` | Stripe test card number from env |
| `${stripe.exp}` | Stripe test card expiration |
| `${stripe.cvc}` | Stripe test card CVC |
| `${stripe.pk_test}` | Stripe test publishable key |
| `${store.temp_inbox_address}` | The address of the scenario's temp inbox (see `check_email`) |
| `${store.name}` | A text that a custom handler kept in `ctx.store.name` |

An unresolved placeholder is left in the string as written.

Text that goes to a model (an `act`, `extract`, `observe` or `assert_visual`
instruction, a `computer_use` task) does not carry the value of
`${env.VAR_NAME}`, or of a `${persona.test_credentials.<name>}` other than
an account name. A credential whose name ends in a word for the account
(`google_account`, `username`, `email`, `login`, `phone`, `account_id`) and
has no word such as `password`, `pw`, `pin`, `code`, `key` or `session` in
it is filled in; every other one, such as `google_password`, `user_pw`,
`otp_code`, `session_id` or a name PixelCheck does not know, is held back,
and its value is also removed from the run's HAR. A credential that says
`secret: true` or `secret: false` in the [persona file](writing-personas.md)
goes by that, whatever its name.
The model sees the placeholder `%VAR_NAME%` (or
`%persona.test_credentials.<name>%`); an `act` or `computer_use` step fills
in the value on this machine as it types it into the page. A URL, a selector,
a text to wait for or expect, and the `inputs` of a custom handler have the
value itself, since no model reads them. In the step's error and output, and in
the file name a `label` gives, the placeholder stands for it.

The placeholder keeps the value out of the text a model reads, not out of
what the page shows. A password field shows dots, but a field that shows
what was typed shows the value in the screenshots the browser agent sends
its model and in the report's screenshots, as it would to anyone watching
the screen.

Put the variables your scenarios read in the project's `.env` or the shell.
The global `~/.pixelcheck/.env` loads only PixelCheck's own settings (the
API key, the `PIXELCHECK_` and `AUDIT_` settings and the other variables
PixelCheck reads itself, such as the `STRIPE_TEST_*` values behind
`${stripe.*}`); any other variable kept there is not loaded.

PixelCheck's own secrets cannot be read: a scenario or persona that names
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ADMIN_COOKIE`, `SLACK_WEBHOOK`,
`TELEGRAM_BOT_TOKEN` or `TELEGRAM_CHAT_ID` does not load. If the site under
test needs the same value, set it under another name.

### Treat a scenario you did not write as code

`${env.VAR_NAME}` reads any other variable this process can read, and the
result can go into a URL, an `act` instruction, an email assertion or a
`computer_use` task. A step declaring

```yaml
- id: open
  type: visit
  url: https://example.test/?k=${env.AWS_SECRET_ACCESS_KEY}
```

sends that value to the host the scenario names. That is intended for scenarios
you wrote; it is worth knowing before you run one you copied from a template, a
shared repository or an example bundle.

Every run logs the variables a scenario read:

```
INFO  scenario read 2 environment variable(s)  variables=["AWS_SECRET_ACCESS_KEY","GITHUB_TOKEN"]
```

Their values are added to the redaction patterns, so they do not survive into
the reports — but redaction does not stop a scenario from sending a value
somewhere. Read the scenario, or run it with only the variables it needs in the
environment.

## Example: critical visual assertion with escalation

`dimensions` is what the critic scores in this step. Without it, the
scenario's `scoring_dimensions` are used. Here any name is allowed. In the
report, each dimension is the average of the checks that scored it.

```yaml
- id: rate-checkout
  type: assert_visual
  critical_review: true             # escalate to Computer Use if score < 8
  dimensions:
    - visual_polish
    - payment_flow_clarity
    - trust_signals
  instruction: |
    Rate this checkout page against Stripe / Linear standards. Look for:
    - Visible security badges and refund policy
    - Three pricing tiers clearly differentiated
    - All copy in ${persona.language}
    - No layout breakage at ${persona.viewport.width}x${persona.viewport.height}
```

## Example: extract with Zod schema

```yaml
- id: extract-pricing
  type: extract
  instruction: Extract the three pricing tiers shown on the page
  schema:
    tiers:
      - name: string
        price: number
        currency: string
        features: string[]
  store_as: pricing_data
```

The `store_as` field stashes the result in `ctx.store.pricing_data` for later steps to reference (e.g. via custom step handlers).

## Example: email verification

```yaml
- id: subscribe
  type: act
  instruction: Submit the newsletter form

- id: check-welcome
  type: check_email
  wait_seconds: 90
  expected_subject_contains: YourApp
```

The auditor automatically creates a mail.tm temp inbox at scenario start if any `check_email` step is present.

## Example: custom handler

```yaml
- id: install-extension
  type: custom
  handler: ./handlers/install-extension.js   # seen from this scenario file
  inputs:
    extension_path: ../../my-extension/dist
```

A handler is a program that runs on your machine, so a run loads none unless
you pass `--allow-custom-handlers` to `pixelcheck run` (in a program,
`runAudit({ allowCustomHandlers: true })`). Without it the file is not loaded,
the step fails, and the message names the file. The network guard does not
cover connections a handler opens by itself.

A path is seen from the folder of the scenario file; an absolute path, a
`file://` URL and the name of an installed package work too. The file is loaded
with `import()`, so it must be runnable JavaScript on your Node (ship `.js`/`.mjs`, not `.ts`,
unless you run pixelcheck under a TS loader). Don't import from pixelcheck's
internal `src/` — only `dist/` is published, so such imports dangle for
installed users; the step/context shapes are duck-typed at runtime. See the
shipped example at `scenarios/handlers/install-extension.js`.

The handler file must default-export an async function `(step, ctx)` returning
a `Partial<StepResult>` (use JSDoc for editor hints):

```javascript
/**
 * @param {{ type: "custom", inputs?: Record<string, unknown> }} step
 * @param {{ store: Record<string, unknown> }} ctx
 * @returns {Promise<{ status: string, output?: Record<string, unknown> }>}
 */
export default async function (step, ctx) {
  // your logic
  return { status: "pass", output: {} };
}
```

## Best practices

### 1. Steps should be coarse and semantic, not fine and mechanical

- **Bad**: `click button.btn-primary > svg.icon`
- **Good**: `Click the "Continue with Google" button`

The point is that Stagehand looks at the accessibility tree and figures out the actual selector. Your YAML should survive UI refactors.

### 2. Use `critical_review` sparingly

Each `critical_review: true` step potentially adds an Opus + Computer Use call (~$0.30-1.00). Use it for the 1-2 most important moments per scenario, not every screenshot.

### 3. Use `wait_for` instead of fixed sleeps

`wait_for` with a selector is faster and more reliable than `wait_for: ms: 5000`. Reserve fixed sleeps for "after toast appears" type race conditions.

### 4. Keep `applies_to.personas` honest

If a scenario only makes sense for paid users, list only paid personas. The runner will skip combinations that don't match.

### 5. Mark login steps as `critical: true`

If login fails, every subsequent step is meaningless. Marking it critical aborts the scenario early instead of producing 20 cascading false-positive failures.

### 6. Localization audits should iterate over multiple pages

A localization scenario should visit 4-6 representative pages and run `assert_visual` on each, not just the home page. Different pages are owned by different developers and bug differently.

### 7. Custom handlers go in `scenarios/handlers/`, not `src/handlers/`

`src/handlers/` is the built-in dispatch table — leave it alone. User-defined logic lives next to the scenarios that use it.
