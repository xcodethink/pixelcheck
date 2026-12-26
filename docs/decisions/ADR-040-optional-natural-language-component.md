# ADR-040 — Make the natural-language component optional

- Status: Accepted (5.0.0)
- Date: 2026-12-26
- Task: optional-natural-language-component
- Related: ADR-035 (attaching Stagehand over CDP), ADR-036 (first-run
  browser reliability), `SECURITY.md`

## Context

Stagehand carries out steps written as instructions ("Click Save"). It was a
regular dependency, and it cost every user three things, whether or not they
wrote such a step:

- **Install size.** A fresh install of 4.0.1 is 300 packages and 198 MB.
  Without Stagehand it is 190 packages and 104 MB.
- **Security findings.** A fresh install resolved one of its dependencies to a
  release that depends on undici 5, which has open advisories and no fixed
  release. `npm audit` reported them to anyone who installed PixelCheck, and
  nothing in PixelCheck could remove them.
- **An open port.** Stagehand 3.x can only join a browser over Chromium's
  debugging port. While the port is open, any program on the machine can
  connect to it and read the browser's cookies.

Most uses do not touch it: `see`, `judge`, `compare`, `diagnose`, `act` with
fixed steps, and scenarios made of scripted steps.

## Decision

1. **An optional peer dependency.** `@browserbasehq/stagehand` moves from
   `dependencies` to `peerDependencies` with `optional: true`, at the same
   range (`~3.7.4`). It is also a development dependency, so the repository's
   own tests still run with it.
2. **One command installs it: `pixelcheck install agent`.** It goes into
   `agent` in PixelCheck's own folder, from a manifest and lockfile that ship
   in the package (`agent-component/`), with `npm ci --ignore-scripts`. Every
   package is one version with a SHA-512 checksum, and none of their install
   scripts run. The user's project is not read or changed. It is installed
   beside the old copy and renamed into place once it loads, so an
   interrupted install leaves no half-installed copy.
3. **The lockfile is derived, not written by hand.** `npm run agent:lock`
   takes the versions from the repository's own lockfile, which are the ones
   the tests run against. `tests/agent-lock.test.ts` is red when the two
   differ. The dependency audit covers this lockfile too.
4. **One loader.** `src/core/agent-component.ts` is the only place that
   imports Stagehand. It looks where Node finds packages from PixelCheck
   first, then in PixelCheck's own folder. A copy outside the supported range
   is skipped, never tried.
5. **Two places code is not taken from.** The current working directory is
   not searched, and a project's `.env` cannot move the folder. Otherwise the
   author of a repository you audit could choose what PixelCheck runs.
6. **Say so before anything starts.** What a run needs is known from its
   steps (`src/core/needs-agent.ts`). A run that needs the component and does
   not have it stops with one message that names the command, before a URL is
   probed or a browser opens. `pixelcheck doctor` lists the component as
   optional: missing is neither a failure nor a warning.
7. **The debugging port is opened only for a run that uses the component**,
   and the first one in a process logs what an open port means.
8. **CI runs the unit suite and the main browser tests twice**, with the
   component and without it.

## Alternatives rejected

- **`optionalDependencies`.** npm installs these by default, so size and
  findings would stay.
- **A separate npm package** (`pixelcheck-agent`). A second package to
  publish, version and keep in step with the first, for the same result.
- **Moving to Stagehand 4.** It changes how the browser is driven. That is a
  migration of its own.
- **Downloading it on first use.** A 125 MB install in the middle of a tool
  call, which many MCP clients stop after a minute, and which nobody asked
  for.
- **Installing into the user's project.** It would change their
  `package.json` and lockfile, and does not work for a global install.

## Consequences

- `npm audit --omit=dev` on a fresh install finds nothing, and the exception
  for undici 5 is gone from `SECURITY.md` and `scripts/check-audit.ts`.
- **Breaking:** scenarios with `act`, `extract` or `observe` steps,
  autonomous scenarios, `explore`, `benchmark`, `audit_url`, `explore_url`,
  `extract`, and `act` calls with an `act` step need `pixelcheck install
  agent` once per machine, and once per CI job. `MIGRATION.md` says so.
- A project that already has another Stagehand version cannot install
  PixelCheck next to it: npm refuses the conflicting peer range. Before, npm
  installed a second copy. The way out is a global install, or a folder of
  its own.
- A copy the user adds to their own project is resolved by their package
  manager and can bring undici 5 back. `SECURITY.md` says so.
- After an upgrade that changes the lockfile, `pixelcheck doctor` reports the
  installed component as coming from another release, and the same command
  replaces it.
- To undo this, move the line back to `dependencies`. The loader finds the
  copy next to PixelCheck first, so nothing else has to change.
