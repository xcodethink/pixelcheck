# ADR-038 — Network guard: judge resolved addresses, and send each tool call's browser through an in-process proxy

- Status: Accepted (4.0.0)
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
- Requests to loopback carry `Sec-Fetch-Site`, `Sec-Fetch-Mode` and
  `Sec-Fetch-Dest`; a WebSocket handshake carries none of them. A navigation
  the browser started keeps `Sec-Fetch-Site: none` through a redirect from
  another site, so a sign-in callback and a page's own redirect look alike.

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
   browser directly are unchanged (the CLI until 5.0.0; see item 9).
5. **Settings.** `PIXELCHECK_ALLOW_PRIVATE=1` allows private networks
   (and `100.64.0.0/10`), but not this machine (item 8) or link-local
   addresses. New: `PIXELCHECK_ALLOW_HOSTS`, a list of `host` or
   `host:port`, allows named hosts (by name or by the address they resolve
   to) for both the given URL and the page's own requests, so an allowed
   intranet page can load its own resources. An entry that is neither is
   ignored, and every refusal (the error before launch and the reply's
   notice) names it. Metadata endpoints stay blocked under every setting.
6. **Upstream proxies.** The proxy forwards through `HTTPS_PROXY` /
   `HTTP_PROXY` (either case, `ALL_PROXY` as fallback), honouring
   `NO_PROXY`, or through a persona's proxy in audits. An `http://` or a
   `socks5://` upstream can be chained; a request that needs one of any other
   kind is refused, and the reply says so, rather than quietly going around
   the user's proxy. The SOCKS5 client is the guard's own (RFC 1928, and RFC
   1929 for a user name and password): it has to tell the proxy which address
   was judged, and to say in words what the proxy answered. A proxy has 4
   seconds to accept the connection and to answer the handshake; the site
   behind it has the time any site has. `PIXELCHECK_USE_SYSTEM_PROXY=1` takes
   the upstream from the network settings of macOS or Windows when no proxy
   variable is set. It is off by default, since a tool call never used those
   settings; a PAC file would need its script run, and is refused by name.
   Through the upstream, the guard asks for a tunnel to the address it
   judged (`CONNECT 203.0.113.5:443`, and `:80` for plain http, with the
   page's `Host` header inside), never to the name. A proxy given the name
   looks it up again on its own network and can reach another address than
   the one judged: a private one, a metadata one, or, for a name this
   machine could not resolve, whatever the proxy's DNS says. A name this
   machine cannot resolve is therefore not sent. `PIXELCHECK_UPSTREAM_RESOLVES=1`
   restores sending names (an absolute-form request for plain http, a
   `CONNECT name:port` tunnel), for a proxy that tunnels only to names or
   only to port 443, or that must resolve internal names; that proxy must
   then refuse private addresses itself. An absolute-form request with the
   address in it is not an option for plain http: a proxy replaces the
   `Host` header with the request target's authority (RFC 9112 §3.2.2), so
   a site served by name would get the wrong host.
7. **The reply says what was refused.** Each refused request is recorded in
   the call's scope, and the reply gets a notice listing the targets (at most
   ten, each once) with the class, the address a name resolved to, and how
   to allow private hosts.
8. **This machine opens by default, behind chain rules.** Checking a local
   dev server is the most common thing an agent asks for, and having to set
   `PIXELCHECK_ALLOW_PRIVATE=1` for it opened every private network as well.
   Now `localhost`, a literal 127.0.0.0/8 address and `[::1]` open without a
   setting. Other spellings of this machine (`localhost.`, `app.localhost`,
   `[::ffff:127.0.0.1]`, `0.0.0.0`, `[::]`) and names that resolve to
   loopback stay refused, so an unusual form or a rebinding name cannot stand
   in for them. The addresses of the machine's own network interfaces (its
   LAN address, a global IPv6 address) are judged as loopback too: a server
   listening on every interface answers there, and judged by class alone
   they were a private network, or public. `PIXELCHECK_BLOCK_LOOPBACK=1` refuses all of it, whatever
   else is set. Inside the proxy, a request to an explicit loopback host is
   decided by chain rules, which no setting skips, so a page from elsewhere
   cannot reach the machine's servers:
   - Each explicit navigation (the tool's `url`, an `act` goto step, a
     scenario's visit, an explore run's start) begins a chain and remembers
     the loopback origin it names, as scheme and port. `localhost`,
     `127.0.0.1` and `[::1]` count as one host.
   - A plain request passes when `Sec-Fetch-Site` is `same-origin` or
     `same-site` (the page's own requests, including to the machine's other
     ports), or when its `Origin` is an explicit loopback host: the browser
     treats `localhost` and `127.0.0.1` as different sites, so a local page
     calling the other spelling arrives as `cross-site`, and a page elsewhere
     cannot claim a loopback `Origin`. A top-level document navigation that is not the page's own
     (`none` or `cross-site`, such as a sign-in callback after an external
     provider) passes only to a remembered origin, or to a local port that a
     `PIXELCHECK_ALLOW_HOSTS` entry names under `localhost`, 127.0.0.0/8 or
     `[::1]`. Such an entry does not open the port to other plain requests.
     Anything else, including
     a request without Fetch Metadata, is refused. Chromium sends Fetch
     Metadata to loopback, which it treats as potentially trustworthy.
     Amended 2026-12-27: WebKit sends none with a synchronous
     `XMLHttpRequest`. To an explicit loopback host such a request passes by
     its loopback `Origin`, or, when it has no `Origin`, by a `Referer` on
     the very site it asks.
   - A `CONNECT` tunnel is answered first and decided on its first bytes,
     read for at most 10 seconds or 16 KB: TLS passes only to a remembered
     `https` origin or a local port an allow entry names (the request inside
     cannot be read, so such a port takes any TLS connection); a WebSocket
     handshake, which carries no Fetch Metadata, passes when its `Origin` is
     an explicit loopback host; a plain request follows the rules above.
   - `compare` runs two pages at once, each with its own proxy and chain.
   - Amended 2026-12-14. An allow entry never opens this machine outright,
     however it spells it: that let any page from any site reach the port.
     An entry for this machine needs its port, under `localhost`,
     127.0.0.0/8, `[::1]` or a `*.localhost` name; one without a port, or
     naming `0.0.0.0`, `[::]` or another spelling, is ignored and named in
     refusals. A `*.localhost` entry puts that name behind the chain rules
     as above (Chromium sends it Fetch Metadata too). A name such as
     `lvh.me` that resolves to loopback and is named with its port goes by
     the chain rules only in a tunnel: TLS by the entry, a WebSocket by its
     `Origin` (an explicit loopback host, a `*.localhost` name, or the same
     name). Over plain http
     Chromium sends such a name no Fetch Metadata, so its plain requests
     are refused, and the tool's URL check says to use `localhost` or a
     `*.localhost` name instead. A navigation back in, and TLS, pass only
     to the port an entry names, under the spelling it names (the three
     explicit spellings count as one).
   - Amended 2026-12-14, second time. `PIXELCHECK_ALLOW_PRIVATE=1` no
     longer opens this machine. With it set, any page could point a name of
     its own at 127.0.0.1 and reach every local port (DNS rebinding), and
     people set it mostly to open `localhost`, which now needs no setting.
     This machine goes by the chain rules under every setting, and
     `0.0.0.0` and `[::]` never open.
9. **Runs from the command line.** Added 2026-12-26, for 5.0.0. The guard
   was left out of them (item 4) because it would have refused the local and
   private addresses they open. It is on for `run`, `explore` and
   `benchmark`, with a policy of its own that avoids that:
   - The addresses the user wrote (config, scenario steps, benchmark task,
     command line) open on their port to any request, this machine's and
     `https` ones included. Nobody but the user chose them, so there is no
     chain to protect. Cloud metadata stays refused, and a written name that
     has led to a public address does not open at a private one.
   - Every name that leads to this machine goes by the chain rules, since
     people test at `myapp.test` or their LAN address. Chromium sends no
     Fetch Metadata there over plain http, so the `Origin` decides.
   - The browser's own account of a request decides where its headers do not
     (`seen-requests.ts`). Measured with a page here that uses a second
     local server in 14 ways, under ten pairs of host names: the chain
     rules alone refused its images, stylesheets, scripts and frames in the
     eight pairs whose names differ, and a redirect to that server in all
     four pairs tried, since these say "cross-site" or "none" just as a
     site elsewhere does. The `Referer` alone would not do: it still names
     the page here when a server elsewhere redirects the request to this
     machine. So the redirects behind a request, which Playwright reports
     and the proxy cannot see, must all have been here too. The MCP server
     keeps the stricter rules: its addresses come from an AI client.
   - A `PIXELCHECK_ALLOW_HOSTS` entry with a port counts as written.
   - Each unit of a run has its own scope, so refusals and remembered names
     do not carry over. A request may sit idle for 15 minutes, as a browser
     without a proxy would wait.
   - Where the guard would change which proxy the browser uses (a proxy in
     the system's network settings, without `PIXELCHECK_USE_SYSTEM_PROXY=1`)
     or cannot forward (an `https://` or SOCKS4 proxy), the run goes on
     without it and says so; `--guard` stops it instead.
   - `runAudit` keeps it off unless asked (`netGuard`): there the program
     around it is in control.
   - Rejected: on only for scenarios the model drives, since the same page
     would then open in one scenario and not in the next; and off with a
     notice, since nobody reads one in CI.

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
  where it used to open; `PIXELCHECK_ALLOW_HOSTS` allows it. `localhost`,
  `127.0.0.1` and `[::1]` open without `PIXELCHECK_ALLOW_PRIVATE=1`, and the
  error for other spellings names the three that work instead of the
  setting. A local app that sends the browser to a second local port (an
  auth server on `:8080`) is refused there until that port is in
  `PIXELCHECK_ALLOW_HOSTS`, and so is a local `https` page that talks to a
  second local `https` port. A local page loading an image or script from
  the other spelling of this machine (`localhost` to `127.0.0.1`) is refused
  too, since such a request carries no `Origin`; `fetch` and XHR calls carry
  one and pass. A proxy set
  only in the operating system's network settings is not used for tool
  calls unless `PIXELCHECK_USE_SYSTEM_PROXY=1` is set; `HTTPS_PROXY` is.
  SOCKS4 and `https://` upstream proxies cannot be chained: a request that would need one is refused, never sent around it,
  and the reply names the proxy; pages on this machine and `NO_PROXY` hosts
  still open. When the guard refuses the document itself (a redirect to a
  refused address), the call fails and names the refused origin, instead
  of returning the guard's 403 page as the site's content.
- **Cost.** One extra local hop per connection and one DNS lookup per new
  connection in the PixelCheck process. Measured on macOS with the result
  cache off, `see` on a local page with 30 images, six runs each: median
  208 ms through the dispatcher with the guard, 208 ms calling the tool
  directly without it.
- **Residual risks.**
  - With an upstream proxy, the check uses this machine's DNS, and the
    upstream is sent the address that check judged. A name only the
    upstream's network can resolve does not open unless
    `PIXELCHECK_UPSTREAM_RESOLVES=1` is set; with it, the upstream resolves
    names on its own network, a name this machine cannot resolve is passed
    to it unjudged, and the upstream must refuse private addresses itself.
  - Some proxy tools (Clash, Surge and others in their TUN or fake-IP
    modes) answer every DNS lookup with an address from `198.18.0.0/15`
    and decide the real destination themselves. The guard judges the fake
    address, which is not private, so it cannot see where such a request
    goes.
  - Link-local addresses (`169.254.0.0/16`, `fe80::/10`) other than the
    metadata endpoints open when `PIXELCHECK_ALLOW_HOSTS` names the address
    itself; `PIXELCHECK_ALLOW_PRIVATE=1` does not open them, since clouds
    run internal services across that range, not only at the metadata
    address. An entry naming the address lets in any name that resolves to
    it, as for a private address.
  - An entry naming a private address lets in every name that resolves to
    it, so a page can reach an allowed intranet host by a rebinding name of
    its own.
  - A name other than `localhost`, 127.0.0.0/8, `[::1]` or `*.localhost`
    that leads to this machine opens over https only, with its `host:port`
    in `PIXELCHECK_ALLOW_HOSTS`. Over plain http the browser sends such a
    name no Fetch Metadata, so the chain rules cannot tell the page's own
    requests from another site's.
  - The library's functions run without the guard, and so does a command with
    `--no-guard`: for a step an AI agent wrote, its address and the page it
    lands on are checked, and nothing else.
  - In a run, a page on this machine that sends no `Referer` cannot load an
    image, a stylesheet or a classic script from this machine under another
    host name, at a port nobody wrote, once a page from elsewhere (a frame
    counts) has been opened in the unit: nothing tells the two apart. An
    entry in `PIXELCHECK_ALLOW_HOSTS` with that port opens it.
  - In a run, an `https` port of this machine that a page here has called is
    open to the unit's other pages until the next visit, for the same reason
    as the next point.
  - Once the caller opens a local `https` page, anything in that call can
    reach that origin over TLS, including a cross-site frame, because the
    request inside the tunnel cannot be read.
  - A page from elsewhere can still navigate the top-level page to the
    local origin the caller opened (a cross-site link or form). It reaches
    only that origin, as a sign-in callback does.
  - A local page reaches every local port by `same-site` requests. The
    caller chose to open it; a public page cannot do the same.
- **Closed since this was proposed.** WebRTC could send UDP that does not
  go through an HTTP proxy; a browser inside a tool call now starts with
  `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. The proxy
  setting also carries `<-loopback>` itself, so requests to this machine's
  addresses go through the guard even when
  `PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK` is set (Playwright
  adds the same rule only when it is not).
- **Not covered.** The PDF reporter renders PixelCheck's own HTML with
  `setContent`, and `doctor` opens a `data:` URL; neither navigates to a
  caller's URL.

## Files changed

- New: `src/core/net-guard/policy.ts`, `judge.ts`, `proxy.ts`, `scope.ts`.
- `src/core/url-guard.ts`: `assertSafeUrlResolved`; `isExplicitLoopback`,
  `PIXELCHECK_BLOCK_LOOPBACK`, and the loopback reasons.
- `src/core/primitives/act.ts`, `src/handlers/index.ts`,
  `src/agent/agent-loop.ts`: begin a chain at each explicit navigation.
- `src/mcp/server.ts`: the guard scope around each call, the notice, closing
  the call's proxies.
- `src/core/browser/open-page.ts`, `src/core/stagehand-wrapper.ts`: start a
  proxy when in a scope.
- `src/mcp/tools/{see,act,extract,judge,compare,diagnose,audit-url,explore-url}.ts`:
  `await assertSafeUrlResolved(url)`.
- `src/mcp/instructions.ts`, `src/mcp/startup.ts`,
  `src/mcp/tools/list-capabilities.ts`: the settings as the agent sees them.
- Tests: `tests/net-guard.test.ts`, `tests/integration/net-guard.test.ts`.
