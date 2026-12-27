# Installation Guide

How to install `pixelcheck` on each platform, in a container, behind a
proxy and on a machine without internet access.

For the **5-minute happy path**, see the [Quick Start in README](../README.md#quick-start).
For **troubleshooting**, jump to the [Common errors](#common-install-errors--fixes) section.

---

## Table of contents

- [System requirements](#system-requirements)
- [Standard install](#standard-install-macos--linux--windows)
- [The optional natural-language component](#the-optional-natural-language-component)
- [Other browsers](#other-browsers)
- [Per-platform prereqs](#per-platform-prereqs)
  - [macOS (Intel + Apple Silicon)](#macos-intel--apple-silicon)
  - [Linux (Ubuntu / Debian)](#linux-ubuntu--debian)
  - [Alpine Linux](#alpine-linux)
  - [Windows (PowerShell or Git Bash)](#windows-powershell-or-git-bash)
  - [WSL2](#wsl2)
- [Docker](#docker)
- [Corporate proxy / firewall environments](#corporate-proxy--firewall-environments)
- [Machines without internet access](#machines-without-internet-access)
- [Common install errors + fixes](#common-install-errors--fixes)
- [Verifying your install](#verifying-your-install)

---

## System requirements

| Resource | Minimum | Recommended | Why |
|---|---|---|---|
| **Node.js** | 22.12.0 | **22.x or 24.x** | declared in `package.json > engines.node`. 22.12 is the oldest 22.x that the optional natural-language component (Stagehand) supports. Node 20 reached end-of-life on 2026-04-30 and was dropped in v2.0.0: it no longer receives security patches, and `better-sqlite3` stopped shipping a prebuilt binary for it after 12.9.0, so installing on Node 20 meant compiling from source |
| **npm** | 9.0.0 | latest bundled with Node 22+ | `package.json > engines.npm` |
| **OS** | macOS 14, Debian 12, Ubuntu 22.04, Windows 11 or Windows Server 2019 | latest stable | [what Playwright's browsers are built for](https://playwright.dev/docs/intro#system-requirements). Linux needs glibc |
| **CPU** | x64 or arm64 | — | `package.json > cpu: ["x64", "arm64"]` |
| **Disk space** | ~500 MB | 1 GB | node_modules (~105 MB) + Chromium runtime (~200 MB) + the optional natural-language component (~125 MB) |
| **RAM** | 2 GB free | 4 GB free | Chromium spawn + audit pipeline |
| **Network** | HTTPS to registry.npmjs.org and cdn.playwright.dev | — | `npm install` and the browser download. api.anthropic.com only when a model works with your API key |

**Tier-1 platforms** (CI-tested every PR via the 8-config matrix):

- ubuntu-latest × Node 22 / 24
- macos-15-intel (Intel x64) × Node 22 / 24
- macos-15 (Apple Silicon arm64) × Node 22 / 24
- windows-latest × Node 22 / 24

**Tier-2** (should work, not tested by us):

- Linux ARM64
- WSL2 — works as Linux, but file-system performance varies

**Not supported**: Alpine and other systems with musl ([why](#alpine-linux)).

---

## Standard install (macOS / Linux / Windows)

### As a project dependency

```bash
npm install pixelcheck
```

### As a one-shot CLI

```bash
npx pixelcheck run
```

### Globally

```bash
npm install -g pixelcheck
pixelcheck run
```

After install, run `npx pixelcheck doctor` to verify your environment.

---

## The optional natural-language component

Steps written as instructions ("Click Save") are carried out by
[Stagehand](https://github.com/browserbase/stagehand). It is not part of the
default install, because it nearly doubles its size and most uses of
PixelCheck do not need it.

| Needs it | Does not |
|---|---|
| Scenario steps `act`, `extract`, `observe` | Every other scenario step |
| Autonomous scenarios, `pixelcheck explore`, `pixelcheck benchmark` | `pixelcheck run` with scenarios made of the other steps |
| MCP tools `audit_url`, `explore_url` and `extract` when a model does them, and `act` calls with an `act` step | The same three when your agent does them, `see`, `judge`, `compare`, `diagnose`, `act` calls with fixed steps, and the rest |

These steps also need `ANTHROPIC_API_KEY`.

```bash
npx pixelcheck install agent
```

This installs into `~/.pixelcheck/agent` (`$PIXELCHECK_HOME/agent` when that
is set in your environment; a project's `.env` cannot move it) and changes
nothing in your project. The versions come from a lockfile inside the
PixelCheck package. npm checks every download against the checksum recorded
there, and no package's install script runs. It uses your npm settings, so
a proxy, a registry mirror or a custom CA works as it does for
`npm install`. After you upgrade PixelCheck, `pixelcheck doctor` says when
the component should be installed again.

To remove it, delete the folder.

A copy in your own project is used first when it is a supported version:

```bash
npm install -D @browserbasehq/stagehand@~3.7.4
```

That way your package manager chooses the versions of its dependencies; run
`npm audit` on them. See [SECURITY.md](../SECURITY.md) for why that tree can
differ from the one `pixelcheck install agent` installs.

---

## Other browsers

PixelCheck drives Chromium, and downloads no other browser by itself. To open
pages in Firefox or WebKit as well (`browser: "firefox"` or
`browser: "webkit"` in the MCP tools `see` and `act`), install them once:

```bash
npx pixelcheck install firefox    # about 300 MB on disk
npx pixelcheck install webkit     # about 300 MB on disk
npx pixelcheck install --all      # every browser, and ffmpeg
npx pixelcheck doctor             # says which browsers are installed
```

They are the builds made for the Playwright version PixelCheck uses, not the
Firefox or Safari you may have, and they go into Playwright's browser folder
(`PLAYWRIGHT_BROWSERS_PATH` moves it). Your own browsers and their settings
are not touched: each start gets a new profile and home folder, deleted
afterwards. On Linux, `npx playwright install-deps firefox webkit` adds the
system libraries they need.

WebKit opens only pages on `localhost` and on hosts named in
`PIXELCHECK_ALLOW_HOSTS`; [SECURITY.md](../SECURITY.md) says why. It is the
engine of Safari, but not the same as Safari on a real iPhone.

Neither has been tried on Windows yet.

PixelCheck needs Playwright 1.66.1 or later in the 1.x line. If your project
has an older one, npm installs a second copy for PixelCheck and leaves yours
as it is. Each copy has browsers of its own.

---

## Per-platform prereqs

### macOS (Intel + Apple Silicon)

Out of the box on macOS 14 or later:

- **Node.js 22.12 or later**: install via the [Node.js LTS installer](https://nodejs.org/) or [Homebrew](https://brew.sh/) (`brew install node`)
- **Xcode Command Line Tools**: required by `node-gyp` for native deps
  ```bash
  xcode-select --install
  ```

That's it — `better-sqlite3` and `sharp` ship prebuilt binaries for
both Intel and Apple Silicon, so no source compile needed.

If you hit a "node-gyp rebuild" error after upgrading Node major
versions, run `npm rebuild` to refresh native bindings.

### Linux (Ubuntu / Debian)

```bash
# Node.js 22.x via NodeSource (recommended — 20.x is past end-of-life)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# Build tools for native deps (better-sqlite3 fallback)
sudo apt-get install -y build-essential python3

# Chromium runtime libs (for Playwright)
npx playwright install-deps chromium
```

Note: `npx playwright install-deps` is a Playwright-provided helper that
installs the exact apt packages Chromium needs (libnss3, libatk1.0-0,
libgbm1, etc). On Ubuntu 24.04+ some package names changed; if it
fails, see Playwright's [system requirements](https://playwright.dev/docs/intro#system-requirements).

### Alpine Linux

PixelCheck does not run on Alpine, nor in the `node:*-alpine` images: the
browser it installs is built for glibc, and Alpine uses musl. In a container,
start from an image based on Debian or Ubuntu, as [below](#docker).

### Windows (PowerShell or Git Bash)

```powershell
# Recommended: install the current Node LTS via the official MSI installer
# https://nodejs.org/

# Verify
node --version    # v22.x.x or newer
npm --version     # 10.x.x
```

For native deps, install
[Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022)
+ select "Desktop development with C++" workload. This gives
`node-gyp` what it needs to compile better-sqlite3 from source if
the prebuilt binary doesn't match your CPU/Node combo.

In **Git Bash** (recommended over PowerShell for the audit CLI), the
default behaviour is the same as Linux. In PowerShell, environment
variable syntax differs:

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
npx pixelcheck run
```

### WSL2

WSL2 (Windows Subsystem for Linux 2) works exactly like Ubuntu — follow
the [Ubuntu / Debian instructions](#linux-ubuntu--debian) inside your
WSL distro. **Performance tip**: keep the project in the WSL filesystem
(`~/projects/...`) rather than mounted Windows drives (`/mnt/c/...`) —
Windows file-system performance is ~10x worse than native ext4.

---

## Docker

Start from Playwright's own image, which has the browsers and the system
libraries they need. This one holds PixelCheck and the project to audit, which
is the folder with your `config.yaml` and `scenarios/`:

```dockerfile
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /audit
RUN npm init -y && npm install pixelcheck playwright@1.66.1
COPY config.yaml ./
COPY scenarios ./scenarios
ENTRYPOINT ["npx", "pixelcheck"]
CMD ["run"]
```

The Playwright version is the same in both lines, so PixelCheck finds the
browsers of the image. With another version it needs other browsers: raise
both together.

```bash
docker build -t my-audit .
docker run --rm --init --ipc=host \
  -e ANTHROPIC_API_KEY -e AUDIT_AUTO_CONSENT=1 \
  -v "$PWD/reports:/audit/reports" \
  my-audit
```

- `-e ANTHROPIC_API_KEY` without a value passes on the one of your shell.
  Never write a key into an image. A run whose scenarios need no model needs
  neither of the two variables; read [PRIVACY.md](../PRIVACY.md) before you
  set the second.
- `--ipc=host` keeps Chromium from running out of shared memory, and `--init`
  ends its processes with the container.
- Scenarios with the steps `act`, `extract` or `observe` need the
  [component](#the-optional-natural-language-component) in the image as well:
  `RUN npx pixelcheck install agent`.
- A site on the host is `host.docker.internal`, a private address: name it in
  `PIXELCHECK_ALLOW_HOSTS` when a page, and not your config, leads there.

---

## Corporate proxy / firewall environments

Set the usual proxy variables in your shell's startup file (`.bashrc`,
`.zshrc`, `$PROFILE`). npm, the browser download and the pages PixelCheck
opens use them.

### Outbound proxy

```bash
export HTTP_PROXY="http://proxy.corp.example:8080"
export HTTPS_PROXY="http://proxy.corp.example:8080"
export NO_PROXY="localhost,127.0.0.1,internal.corp.example"

# npm config (alternative; persists per-user)
npm config set proxy http://proxy.corp.example:8080
npm config set https-proxy http://proxy.corp.example:8080
```

Requests to the Anthropic API, which PixelCheck makes only when a model works
with your API key, are made by Node.js. Node.js uses the proxy variables only
when you tell it to, from version 22.21 on:

```bash
export NODE_USE_ENV_PROXY=1
```

The browser reaches pages differently in the two ways PixelCheck runs:

- **MCP tool calls** (`see`, `act`, `extract`, audits): the browser sends
  every request to PixelCheck's network guard, which forwards it through
  `HTTPS_PROXY` (https and WebSocket) or `HTTP_PROXY` (plain http), with
  `ALL_PROXY` as the fallback for both, and honours `NO_PROXY`. A persona's
  own proxy, when it has one, is used instead. Set the variables in the
  MCP server's `env` in your client's config. The proxy can be an
  `http://` or a `socks5://` one; a user name and password go into its
  address (`socks5://user:password@proxy.corp.example:1080`), with
  characters such as `@`, `:` and `/` percent-encoded. With another kind of
  proxy (`https://`, `socks4://`), or one that does not answer, pages on
  this machine and `NO_PROXY` hosts still open, and other pages fail with an
  error that names the proxy. Pages on this machine never go through the
  proxy. The guard looks each name up on this machine and asks the proxy for
  a connection to the address it checked (`CONNECT 203.0.113.5:443`, and
  `:80` for plain http), not to the name.
  If your proxy has to resolve internal names itself, or tunnels only to
  names or only to port 443, set `PIXELCHECK_UPSTREAM_RESOLVES=1` as well;
  the proxy then gets names and must refuse private addresses itself.
- **The command line** (`run`, `explore`, `benchmark`): the same, behind the
  same guard. With `--no-guard`, the browser uses Chromium's own proxy
  settings.

A proxy that is set only in the network settings of macOS or Windows is not
used in tool calls. To use it, set `PIXELCHECK_USE_SYSTEM_PROXY=1` and no proxy
variable; the hosts those settings except are then reached directly. A proxy
chosen by a PAC file or by automatic discovery cannot be used, and pages
elsewhere then fail with an error that says so: set `HTTPS_PROXY` and
`HTTP_PROXY` to the proxy instead. Without the switch, a run on the command
line that finds a proxy in the settings goes through that proxy without the
guard, and says so.

### Self-signed certificates / corporate MITM

If your proxy intercepts TLS (corporate MITM), you'll need to add the
internal CA to Node's trust store:

```bash
# One-shot for current session
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/corp-ca.pem

# Persistent
echo 'export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/corp-ca.pem' >> ~/.zshrc
```

npm reads the same variable. Do not switch the check of certificates off
instead: whoever is on the way can then change what you install.

### Verifying connectivity

```bash
# Anthropic API
curl -I https://api.anthropic.com/v1/messages

# Chromium download CDN (Playwright)
curl -I https://cdn.playwright.dev/

# npm registry
npm ping
```

Then ask `doctor` for a full environment report:

```bash
npx pixelcheck doctor --verbose
```

---

## Machines without internet access

Install on a machine with internet access that has the **same operating system
and processor**, and take the whole folder over. The browser is put into the
folder too:

```bash
mkdir pixelcheck-offline && cd pixelcheck-offline
npm init -y
export PLAYWRIGHT_BROWSERS_PATH="$PWD/browsers"
npm install pixelcheck
cd .. && tar czf pixelcheck-offline.tar.gz pixelcheck-offline
```

On the machine without:

```bash
tar xzf pixelcheck-offline.tar.gz && cd pixelcheck-offline
export PLAYWRIGHT_BROWSERS_PATH="$PWD/browsers"
npx pixelcheck doctor --for mcp --skip-network
```

`doctor` opens a page in the browser and starts the MCP server, so `Ready.`
means that it works. Set `PLAYWRIGHT_BROWSERS_PATH` wherever PixelCheck runs,
in the MCP server's `env` too.

What works there:

- everything that needs no model: `see` and `act` with fixed steps, the
  commands for one page, `pixelcheck test`, and `pixelcheck run` with scenarios
  of fixed steps, `assert_a11y` among them;
- the reviews and audits your AI does itself, when your AI runs inside the
  network;
- not what PixelCheck asks the Anthropic API for. It has no other model. If
  your network has a relay for that API, set `ANTHROPIC_BASE_URL` to it in the
  shell.

---

## Common install errors + fixes

| Error | Likely cause | Fix |
|---|---|---|
| `EACCES: permission denied` on `npm install -g` | Running global install as non-root in a system-owned `node_modules` | Use a user-level Node manager (nvm / fnm / volta) — never `sudo npm install -g` |
| `Failed to launch chromium` on Linux | Missing system libraries (libnss3, libgbm1, etc) | `npx playwright install-deps chromium` |
| `node-gyp rebuild` failure on Windows | Missing Visual Studio Build Tools | Install MSVC Build Tools + "Desktop development with C++" workload |
| `node-gyp rebuild` failure on macOS | Missing Xcode CLT | `xcode-select --install` |
| `Cannot find module 'better-sqlite3'` after Node major upgrade | Stale native binding from old Node ABI | `npm rebuild better-sqlite3` (or `npm rebuild` for everything) |
| `Error: ENOENT: no such file or directory ... chromium` | `npm install` skipped the browser download | `npx pixelcheck install` (or `pixelcheck doctor --fix`) |
| `Firefox is not installed` or `WebKit is not installed` in a reply | A call asked for that `browser`, which PixelCheck never downloads by itself | `npx pixelcheck install firefox`, or `webkit` |
| `Stagehand not installed` | A natural-language step, or a run the model drives, without the optional component | `npx pixelcheck install agent`. In CI, run it before `pixelcheck run` |
| `Video was not recorded: ffmpeg is missing` in a report or reply | Only the browser was downloaded (older installs, or a cache copied without `ffmpeg-<rev>/`) | `npx pixelcheck install` (or `pixelcheck doctor --fix`) |
| `request to https://api.anthropic.com failed, reason: self-signed certificate in certificate chain` | Corporate MITM proxy without trusted CA | Set `NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem` |
| `request failed, reason: getaddrinfo ENOTFOUND api.anthropic.com` | Outbound DNS / firewall blocking | Behind a proxy, set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` ([more](#outbound-proxy)); or allow `api.anthropic.com` in the firewall |
| `Error [ERR_REQUIRE_ESM]: require() of ES Module` | Trying to use the package as CommonJS | This is an ESM-only package; use `import` or set `"type": "module"` in your project |
| `npm error code ERESOLVE` naming `@browserbasehq/stagehand` | Your project has a Stagehand version PixelCheck does not work with | Install PixelCheck globally (`npm install -g pixelcheck`), or in a folder of its own, and use `pixelcheck install agent` |
| `npm error code ERESOLVE — peer dep mismatch` | Conflicting peer dep version with another package in your project | Try `npm install --legacy-peer-deps` (last resort); ideally pin the conflicting package |

---

## Verifying your install

After install, run this. It needs no API key:

```bash
npx pixelcheck doctor --for mcp
```

It launches the headless browser and opens a page, starts the MCP server and
lists its tools. Exit code 0 and `Ready.` under "MCP page tools and reviews" mean the
install works. npm 7 and later hide what install scripts print, so this is
also how you see that the browser download happened.

Then, once the server is registered with your AI client (see the
[README](../README.md#register-with-your-client)), ask it:

> Use pixelcheck's `see` tool to open https://example.com and tell me the page title.

The answer should be "Example Domain".

`pixelcheck run` needs an API key for steps a model does. To check the key, set
`ANTHROPIC_API_KEY` and run `npx pixelcheck doctor` without `--for mcp`: the
second part asks Anthropic whether it is valid, by listing models, which costs
nothing. The [Quick Start in the README](../README.md#quick-start) walks
through a first audit.

---

## Getting help

- **Bug reports**: [GitHub Issues](https://github.com/xcodethink/pixelcheck/issues)
- **Security disclosures**: [SECURITY.md](../SECURITY.md)
- **Stuck on install**: open a discussion / issue with `[install]` in
  the title + your platform / Node version / full `doctor --verbose`
  output

---

**Last updated**: 2026-12-27
