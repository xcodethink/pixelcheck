/**
 * What `pixelcheck-mcp` says about itself outside the MCP protocol.
 *
 * - On start it writes one line to stderr, so a person who runs it by hand
 *   (or reads a client's server log) sees that it is up and waiting. When
 *   stdin is a terminal it adds that the program is meant to be started by
 *   an MCP client. stdout stays reserved for the protocol.
 * - A setting in its environment that it cannot use is said there too, and by
 *   `list_capabilities` and `doctor` ({@link settingProblems}).
 * - `--version` and `--help` print and exit without starting the server.
 * - After an upgrade, a client keeps talking to the old server process
 *   until it reconnects. {@link makeInstalledVersionCheck} notices when the
 *   installed package.json names another version than the running server,
 *   and the server adds a line saying so to each tool reply.
 */

import * as fs from "node:fs";
import { replySettingProblem } from "./reply-shape.js";
import type { TextContent, ToolContent, ToolResult } from "./result.js";
import { TOOL_GROUPS, toolsSettingProblem } from "./tool-groups.js";

const SETUP_URL = "https://github.com/xcodethink/pixelcheck#mcp-server";

/** The stderr lines written when the server starts. */
export function startupLines(version: string, stdinIsTTY: boolean): string[] {
  const lines = [`pixelcheck-mcp ${version} running on stdio, waiting for an MCP client`];
  if (stdinIsTTY) {
    lines.push(
      `This program is started by an MCP client, not run by hand; setup: ${SETUP_URL}. Press Ctrl+C to exit.`,
    );
  }
  return lines;
}

/** The settings in the server's environment that cannot be used as they are, a sentence or two each. The server starts all the same. */
export function settingProblems(): string[] {
  return [toolsSettingProblem(), replySettingProblem()].filter((problem) => problem !== null);
}

/** `text` in the help's second column, on lines that fit a terminal. */
function wrapped(text: string): string {
  const lines = [""];
  for (const word of text.split(" ")) {
    const last = lines[lines.length - 1]!;
    if (last.length + word.length > 48) lines.push(`  ${word}`);
    else lines[lines.length - 1] = last === "" ? word : `${last} ${word}`;
  }
  return lines.map((line) => " ".repeat(31) + line).join("\n");
}

/** `pixelcheck-mcp --help`. */
export function serverHelp(version: string): string {
  return `pixelcheck-mcp ${version}: the PixelCheck MCP server.

An MCP client (Claude Code, Claude Desktop, Cursor, Codex and others) starts
this program and talks to it over stdin and stdout. It is not meant to be
run by hand. Setup: ${SETUP_URL}

Options:
  --version   print the version and exit
  --help      print this help and exit

Environment:
  PIXELCHECK_TOOLS             groups of tools to offer, such as core,test (default all):
${Object.entries(TOOL_GROUPS).map(([group, tools]) => wrapped(`${group}: ${tools.join(", ")}`)).join("\n")}
  ANTHROPIC_API_KEY            a model then does the audits and reviews, not your AI
  PIXELCHECK_JUDGE_BY=caller   has the client's AI do them even with a key
  PIXELCHECK_ALLOW_PRIVATE=1   lets it open private network addresses
  PIXELCHECK_ALLOW_HOSTS       hosts it may open even when private (host or host:port)
  PIXELCHECK_BLOCK_LOOPBACK=1  refuses localhost and the rest of this machine's addresses
  PIXELCHECK_UPSTREAM_RESOLVES=1
                               lets an upstream proxy look names up itself
  PIXELCHECK_USE_SYSTEM_PROXY=1
                               uses the proxy of the macOS or Windows network settings
  PIXELCHECK_STEALTH=1         makes audits hide that the browser is automated
  PIXELCHECK_MAX_SESSIONS      browsers it keeps open for named sessions (default 3)
  PIXELCHECK_SESSION_IDLE_MINUTES
                               minutes after which an unused one is closed (default 30)
`;
}

/** What the command line asks for. Anything else starts the server, as before. */
export function parseServerArgs(argv: readonly string[]): "version" | "help" | "serve" {
  if (argv.includes("--version") || argv.includes("-v")) return "version";
  if (argv.includes("--help") || argv.includes("-h")) return "help";
  return "serve";
}

/**
 * A function that returns a notice when the package.json at `pkgPath` names
 * a different version than `runningVersion`, and null otherwise (also when
 * the file cannot be read). The file is read again only when its
 * modification time changes, so a call costs one `stat`.
 */
export function makeInstalledVersionCheck(
  pkgPath: string,
  runningVersion: string,
  fsImpl: Pick<typeof fs, "statSync" | "readFileSync"> = fs,
): () => string | null {
  let seenMtimeMs: number | undefined;
  let notice: string | null = null;
  return () => {
    let mtimeMs: number;
    try {
      mtimeMs = fsImpl.statSync(pkgPath).mtimeMs;
    } catch {
      return null;
    }
    if (mtimeMs === seenMtimeMs) return notice;
    seenMtimeMs = mtimeMs;
    notice = null;
    try {
      const pkg = JSON.parse(String(fsImpl.readFileSync(pkgPath, "utf8"))) as { version?: unknown };
      if (typeof pkg.version === "string" && pkg.version !== runningVersion) {
        notice =
          `PixelCheck ${pkg.version} is installed, but this server is still ${runningVersion}. ` +
          "Reconnect the server to use the installed version (Claude Code: /mcp, then reconnect pixelcheck).";
      }
    } catch {
      // Unreadable or mid-write: say nothing, and look again next time.
      seenMtimeMs = undefined;
    }
    return notice;
  };
}

/** The reply with `notice` added as its last text block. */
export function withNotice<C extends ToolContent>(
  result: ToolResult<C>,
  notice: string | null,
): ToolResult<C | TextContent> {
  if (!notice) return result;
  return { ...result, content: [...result.content, { type: "text", text: notice }] };
}
