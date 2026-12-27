#!/usr/bin/env node
/**
 * Call the installed `pixelcheck-mcp` the way an MCP client does: started by
 * name from PATH, JSON-RPC over stdio. scripts/smoke-fresh-home.sh runs this
 * after a global install into an empty HOME.
 *
 *   node scripts/smoke-mcp-calls.mjs <expected-version>
 *
 * 1. `initialize` answers with the expected version.
 * 2. `see` on a page served from 127.0.0.1 is not an error, and returns the
 *    page title, fenced as page text from that origin, and a screenshot that
 *    exists on disk.
 * 3. `audit_url` needs the optional natural-language component, which a plain
 *    install does not have: the call is an error that names the command to
 *    install it, and the model is never called.
 * 4. That command, `pixelcheck install agent`, installs it.
 * 5. `audit_url` with a fake key, against a stand-in for the model API that
 *    answers every request with 401, is an error that names the rejected key,
 *    not a missing browser or ffmpeg. The stand-in must have been called.
 *
 * Needs no API key and spends nothing. Exits non-zero on the first failure.
 */

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as readline from "node:readline";

const expectedVersion = process.argv[2];
if (!expectedVersion) {
  console.error("usage: node scripts/smoke-mcp-calls.mjs <expected-version>");
  process.exit(2);
}

const PAGE_TITLE = "PixelCheck fresh-install smoke";
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${PAGE_TITLE}</title></head>
<body><h1>Fresh install</h1><p>If an agent can read this, the install works.</p><a href="/next">Next</a></body></html>`;

function fail(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** Start `pixelcheck-mcp` from PATH and speak newline-delimited JSON-RPC to it. */
function startServer(env) {
  // On Windows the command is a .cmd file, which only a shell starts.
  const child = spawn("pixelcheck-mcp", [], { env, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  child.on("error", (err) => fail(`could not start pixelcheck-mcp from PATH: ${err.message}`));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const settle = pending.get(msg.id);
    if (settle) {
      pending.delete(msg.id);
      settle(msg);
    }
  });

  function request(method, params, timeoutMs) {
    const id = nextId++;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: no answer within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const early = exited.then(({ code, signal }) => {
      throw new Error(
        `pixelcheck-mcp exited (code ${code}, signal ${signal}) before answering ${method}.\n${stderr.slice(-2000)}`,
      );
    });
    return Promise.race([answer, early]);
  }

  function notify(method, params) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timer);
  }

  return { request, notify, close, stderr: () => stderr };
}

async function initialize(server, label) {
  const r = await server.request(
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fresh-install-smoke", version: "0" },
    },
    60_000,
  );
  const version = r.result?.serverInfo?.version;
  if (version !== expectedVersion) {
    fail(`${label}: initialize answered version ${version}, expected ${expectedVersion}`);
  }
  server.notify("notifications/initialized", {});
}

function textOf(reply) {
  return (reply.result?.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

async function callTool(server, name, args, timeoutMs) {
  const reply = await server.request("tools/call", { name, arguments: args }, timeoutMs);
  if (reply.error) fail(`${name}: JSON-RPC error ${JSON.stringify(reply.error)}`);
  return reply;
}

// ── a page to look at, and a stand-in for the model API ──────────────────

const page = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
const pageUrl = `http://127.0.0.1:${await listen(page)}/`;

const modelRequests = [];
const fakeModel = http.createServer((req, res) => {
  modelRequests.push(`${req.method} ${req.url}`);
  req.resume();
  res.writeHead(401, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
});
const modelUrl = `http://127.0.0.1:${await listen(fakeModel)}`;

const baseEnv = { ...process.env, PIXELCHECK_ALLOW_PRIVATE: "1" };
delete baseEnv.ANTHROPIC_API_KEY;
delete baseEnv.ANTHROPIC_BASE_URL;

try {
  // 1 + 2: no key, `see` on the local page.
  {
    const server = startServer(baseEnv);
    await initialize(server, "see");
    const reply = await callTool(server, "see", { url: pageUrl }, 180_000);
    const text = textOf(reply);
    if (reply.result?.isError) fail(`see returned an error:\n${text.slice(0, 2000)}`);
    let result;
    try {
      result = JSON.parse(reply.result.content[0].text);
    } catch {
      fail(`see: the first content block is not JSON:\n${text.slice(0, 2000)}`);
    }
    if (result.status !== "ok") fail(`see: status ${result.status}: ${result.error ?? ""}`);
    // Page text in a reply is fenced: <<<UNTRUSTED:token from origin>>>text<<<END:token>>>.
    const fence = /^<<<UNTRUSTED:([0-9a-f]{8}) from (\S+)>>>([\s\S]*)<<<END:\1>>>$/.exec(String(result.title));
    if (!fence) fail(`see: title ${JSON.stringify(result.title)} is not fenced as page text`);
    if (fence[2] !== new URL(pageUrl).origin) fail(`see: title fenced as from ${fence[2]}, expected ${new URL(pageUrl).origin}`);
    if (fence[3] !== PAGE_TITLE) fail(`see: title ${JSON.stringify(fence[3])}, expected ${JSON.stringify(PAGE_TITLE)}`);
    if (!result.screenshot?.path || !fs.existsSync(result.screenshot.path)) {
      fail(`see: no screenshot on disk (${result.screenshot?.path ?? "none"})`);
    }
    console.log(`see: ok, title "${fence[3]}", screenshot ${result.screenshot.width}x${result.screenshot.height}`);
    await server.close();
  }

  // A fake key, and the stand-in as the model API.
  const withKey = () =>
    startServer({
      ...baseEnv,
      ANTHROPIC_API_KEY: "sk-ant-smoke-not-a-real-key",
      ANTHROPIC_BASE_URL: modelUrl,
    });

  // 3: `audit_url` before the component is installed.
  {
    const server = withKey();
    await initialize(server, "audit_url without the component");
    const reply = await callTool(server, "audit_url", { url: pageUrl }, 60_000);
    const text = textOf(reply);
    if (reply.result?.isError !== true || !text.includes("pixelcheck install agent")) {
      fail(`audit_url without the component did not name the install command:\n${text.slice(0, 2000)}`);
    }
    if (modelRequests.length > 0) fail("audit_url without the component called the model");
    console.log("audit_url: refused without the component, and named the install command");
    await server.close();
  }

  // 4: install it.
  {
    // On Windows the command is a .cmd file, which only a shell starts.
    const r = spawnSync("pixelcheck install agent", { env: baseEnv, encoding: "utf8", timeout: 600_000, shell: true });
    if (r.error) fail(`pixelcheck install agent could not be run: ${r.error.message}`);
    if (r.status !== 0) fail(`pixelcheck install agent exited ${r.status}:\n${r.stdout}${r.stderr}`);
    console.log(r.stdout.trim());
  }

  // 5: the fake key is rejected.
  {
    const server = withKey();
    await initialize(server, "audit_url");
    const reply = await callTool(server, "audit_url", { url: pageUrl }, 300_000);
    const text = textOf(reply);
    if (reply.result?.isError !== true) fail(`audit_url with a fake key was not an error:\n${text.slice(0, 2000)}`);
    if (/ffmpeg|browser is not installed|Executable doesn't exist/i.test(text)) {
      fail(`audit_url failed on the install, not on the key:\n${text.slice(0, 2000)}`);
    }
    if (!/401|authentication|API key|ANTHROPIC_API_KEY/i.test(text)) {
      fail(`audit_url did not say the key was rejected:\n${text.slice(0, 2000)}`);
    }
    if (modelRequests.length === 0) fail("audit_url never called the model stand-in (ANTHROPIC_BASE_URL)");
    console.log(`audit_url: failed on the key as expected; ${modelRequests.length} request(s) to the stand-in`);
    console.log(text.split("\n").slice(0, 3).join("\n"));
    await server.close();
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  page.close();
  fakeModel.close();
}
