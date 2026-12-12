# ADR-038 — Network guard: judge resolved addresses, and send each tool call's browser through an in-process proxy

- Status: Proposed
- Date: 2026-12-12
- Task: network-guard
- Amends: the URL guard (`src/core/url-guard.ts`)

## Context

Until now the URL guard checked one thing: the URL a tool was given, by its
spelling. Two gaps followed.

1. **Names were not resolved.** `http://10.0.0.5.nip.io/`, or any name whose
   DNS answer is a private address, passed the check, and the browser then
   connected to the private address.
2. **Only the first URL was checked.** Everything the page did afterwards
   went straight to the network: a top-level redirect, an iframe, an image,
   `fetch`, a WebSocket, a Worker's WebSocket, a Service Worker. A public
   page could point any of those at the machine's other services or at the
   cloud metadata endpoint, and the reply would carry what came back.

Facts measured before choosing (Playwright 1.65.2, Chromium 159, macOS):

- `context.route` does not see a redirect's target: by the time a handler
  could refuse it, the request has already reached the server. It does not
  see a WebSocket at all (that needs `routeWebSocket`, which cannot see a
  Worker's socket).
- A proxy given to `browser.newContext({ proxy })` receives every request of
  that context: `127.0.0.1` and `localhost` (Playwright does not bypass
  loopback unless `bypass` says so), each hop of a redirect, and WebSockets,
  which Chromium sends as `CONNECT` tunnels. Basic credentials given to
  Playwright are answered after the first 407.

## Decision

1. **Resolve, then judge.** `judgeHost` classifies a host by every address
   it resolves to. Any metadata address refuses the host under every
   setting; otherwise the first address that passes is used, and the host is
   refused when none passes. `assertSafeUrlResolved` applies this to the URL
   a tool is given (the eight URL tools call it in place of `assertSafeUrl`),
   so a name that resolves to a private address is refused before a browser
   starts, with the address in the message.
2. **An in-process proxy per browser context.** Inside an MCP tool call the
   browser context is created with a proxy that `startGuardProxy` runs in the
   PixelCheck process. Every connection is judged before it is made, and the
   proxy connects to the address it judged, so DNS cannot answer differently
   between the check and the connection. Refused plain-HTTP requests get a
   403 with `X-PixelCheck-Blocked`; refused tunnels get a 403 to `CONNECT`.
3. **Hardening.** The proxy listens on 127.0.0.1 only, on a random port, and
   requires a user name and password made up for it, so another process on
   the machine cannot use it as an open relay or borrow the upstream proxy's
   login. It closes with the browser, and the server closes every proxy a
   call started when the call ends, whichever path the call took.
4. **Where it attaches.** The MCP dispatcher runs each call in a guard scope
   (`AsyncLocalStorage`, like the call scope and the cost guard). The page
   factory (`open-page.ts`: `see`, `act`, `extract`, and through them
   `judge`, `compare`, `diagnose`) and the audit session launcher
   (`stagehand-wrapper.ts`: `audit_url`, `explore_url`) start a proxy only
   when they find a scope. The CLI, the library, and tests that drive a
   browser directly are unchanged.
5. **Settings.** `PIXELCHECK_ALLOW_PRIVATE=1` allows every non-metadata
   class, as before. New: `PIXELCHECK_ALLOW_HOSTS`, a list of `host` or
   `host:port`, allows named hosts (by name or by the address they resolve
   to) for both the given URL and the page's own requests, so an allowed
   intranet page can load its own resources. An entry that is neither is
   ignored, and every refusal (the error before launch and the reply's
   notice) names it. Metadata endpoints stay blocked under every setting.
6. **Upstream proxies.** The proxy forwards through `HTTPS_PROXY` /
   `HTTP_PROXY` (either case, `ALL_PROXY` as fallback), honouring
   `NO_PROXY`, or through a persona's proxy in audits. Only an `http://`
   upstream can be chained; any other scheme fails the launch with a message
   that says so, rather than quietly going around the user's proxy.
7. **The reply says what was refused.** Each refused request is recorded in
   the call's scope, and the reply gets a notice listing the targets (at most
   ten, each once) with the class, the address a name resolved to, and how
   to allow private hosts.

## Alternatives rejected

- **`context.route` with a DNS lookup.** Cannot refuse a redirect target
  before it is reached, cannot see WebSockets, and would need Service
  Workers blocked (`serviceWorkers: 'block'`), which breaks local apps that
  mock their API with a Service Worker. Measured, not assumed (see Context).
- **Chromium's `--host-resolver-rules`.** Maps names, but cannot express
  "refuse every private address", and does nothing about redirects to
  literal addresses.
- **An operating-system firewall rule.** Not something a package installed
  with npm can set up, and it would apply to the whole machine.

## Consequences

- **Behaviour changes.** A page that resolves to a private or `100.64/10`
  address (an internal preview domain, a Tailscale machine name) is refused
  where it used to open; `PIXELCHECK_ALLOW_HOSTS` allows it. A proxy set
  only in the operating system's network settings is not used for tool
  calls; `HTTPS_PROXY` is. Socks and `https://` upstream proxies are not
  supported inside tool calls.
- **Cost.** One extra local hop per connection and one DNS lookup per new
  connection in the PixelCheck process. Measured on macOS with the result
  cache off, `see` on a local page with 30 images, six runs each: median
  208 ms through the dispatcher with the guard, 208 ms calling the tool
  directly without it.
- **Residual risks.**
  - With an upstream proxy, the check uses this machine's DNS; the upstream
    resolves names on its own network, and a name this machine cannot
    resolve is passed to it unjudged.
  - WebRTC can send UDP that does not go through an HTTP proxy.
  - Loopback stays blocked by default, as before. Allowing `localhost` by
    default, and the chain rules that keep a public page from reaching the
    machine's other ports once it is allowed, are the next change; they
    build on this proxy.
- **Not covered.** The PDF reporter renders PixelCheck's own HTML with
  `setContent`, and `doctor` opens a `data:` URL; neither navigates to a
  caller's URL.

## Files changed

- New: `src/core/net-guard/policy.ts`, `judge.ts`, `proxy.ts`, `scope.ts`.
- `src/core/url-guard.ts`: `assertSafeUrlResolved`.
- `src/mcp/server.ts`: the guard scope around each call, the notice, closing
  the call's proxies.
- `src/core/browser/open-page.ts`, `src/core/stagehand-wrapper.ts`: start a
  proxy when in a scope.
- `src/mcp/tools/{see,act,extract,judge,compare,diagnose,audit-url,explore-url}.ts`:
  `await assertSafeUrlResolved(url)`.
- Tests: `tests/net-guard.test.ts`, `tests/integration/net-guard.test.ts`.
