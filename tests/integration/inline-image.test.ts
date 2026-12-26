/**
 * `inline_image` over stdio against a real browser: the image a client gets
 * is the page, and what is typed into a password or token field is not in it.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

const form = (password: string, token: string, name: string) => `<!doctype html><title>Sign in</title>
<style>body { margin: 0; font: 20px monospace } input { display: block; width: 500px; height: 40px; font: 20px monospace }</style>
<input type="password" id="pw" value="${password}">
<input name="session_token" id="tok" value="${token}">
<input name="username" id="user" value="${name}">
<button id="b" onclick="document.body.style.background = 'rgb(0, 200, 0)'">Go</button>`;

const PAGES: Record<string, string> = {
  "/a": form("hunter2", "tok-abc", "alice"),
  "/other-secrets": form("a-much-longer-password", "tok-zzzzzzzzzzzzzzzzz", "alice"),
  "/other-name": form("hunter2", "tok-abc", "bob"),
  "/tall": `<!doctype html><title>Tall</title><body style="margin:0"><div style="height:9900px"></div><div style="height:100px;background:rgb(200,0,0)"></div>`,
};

interface Block { type: string; text?: string; data?: string; mimeType?: string }
interface Reply { isError?: boolean; content: Block[]; structuredContent?: unknown }

let server: http.Server;
let base: string;
let workspace: string;
let client: Client;

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "inline-image-e2e-"));
  server = http.createServer((req, res) => {
    const page = PAGES[req.url ?? ""];
    res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" }).end(page ?? "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: path.join(workspace, "home"),
  };
  delete env.ANTHROPIC_API_KEY;
  delete env.PIXELCHECK_INLINE_IMAGE;
  client = new Client({ name: "inline-image", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env, cwd: workspace, stderr: "ignore" }),
  );
}, 60_000);

afterAll(async () => {
  await client?.close().catch(() => {});
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown>): Promise<Reply> =>
  (await client.callTool({ name, arguments: args })) as unknown as Reply;

function jpeg(reply: Reply): Buffer {
  const images = reply.content.filter((c) => c.type === "image");
  expect(images).toHaveLength(1);
  return Buffer.from(images[0]!.data!, "base64");
}

describe("an image in the reply", () => {
  it("is there only when asked for", async () => {
    const plain = await call("see", { url: `${base}/a` });
    expect(plain.content.map((c) => c.type)).toEqual(["text"]);
    expect(JSON.parse(plain.content[0]!.text!)).not.toHaveProperty("inline_image");

    const asked = await call("see", { url: `${base}/a`, inline_image: true });
    expect(asked.content.map((c) => c.type)).toEqual(["text", "text", "image"]);
    expect(asked.structuredContent).toBeUndefined();
    const result = JSON.parse(asked.content[0]!.text!) as { inline_image: { width: number }; screenshot: { path: string } };
    const { width } = await sharp(jpeg(asked)).metadata();
    expect(width).toBe(result.inline_image.width);
    // The same picture as the file.
    const [inReply, onDisk] = await Promise.all(
      [jpeg(asked), result.screenshot.path].map((f) => sharp(f).removeAlpha().raw().toBuffer()),
    );
    let off = 0;
    for (let i = 0; i < onDisk!.length; i++) off += Math.abs(onDisk![i]! - inReply![i]!);
    expect(off / onDisk!.length).toBeLessThan(2);
  }, 60_000);

  it("does not show what a password or token field holds", async () => {
    const [a, otherSecrets, otherName] = await Promise.all(
      ["/a", "/other-secrets", "/other-name"].map(async (p) => jpeg(await call("see", { url: base + p, inline_image: true }))),
    );
    expect(otherSecrets!.equals(a!)).toBe(true);
    // The comparison would show a difference: an ordinary field is in the image.
    expect(otherName!.equals(a!)).toBe(false);
  }, 60_000);

  it("holds one part of a tall page, and every file it names opens", async () => {
    const reply = await call("see", { url: `${base}/tall`, image_part: 9 });
    const info = (JSON.parse(reply.content[0]!.text!) as { inline_image: { part: number; parts: number; y: number; rows: number } })
      .inline_image;
    expect(info.part).toBe(info.parts);
    expect(info.y + info.rows).toBe(10_000);
    const { data, info: raw } = await sharp(jpeg(reply)).raw().toBuffer({ resolveWithObject: true });
    expect(data[(raw.height - 10) * raw.width * raw.channels]).toBeGreaterThan(180);
    const [, first, name] = /All parts: (\S+image-part-)1\.jpg to (image-part-\d+)\.jpg/.exec(reply.content[1]!.text!)!;
    expect(name).toBe(`image-part-${info.parts}`);
    for (let n = 1; n <= info.parts; n++) {
      expect((await sharp(`${first}${n}.jpg`).metadata()).width).toBe(1280);
    }
  }, 60_000);

  it("of act is the last screenshot", async () => {
    const reply = await call("act", {
      url: `${base}/a`,
      steps: [{ type: "screenshot" }, { type: "click", selector: "#b" }],
      inline_image: true,
    });
    const { data, info } = await sharp(jpeg(reply)).raw().toBuffer({ resolveWithObject: true });
    const at = (info.height - 20) * info.width * info.channels + (info.width - 20) * info.channels;
    expect(data[at + 1]).toBeGreaterThan(180);
    expect(data[at]).toBeLessThan(30);
  }, 60_000);

  it("is left out of an error reply, which says so", async () => {
    const reply = await call("act", {
      url: `${base}/a`,
      steps: [{ type: "click", selector: "#missing", timeout_ms: 300 }],
      inline_image: true,
    });
    expect(reply.isError).toBe(true);
    expect(reply.content.every((c) => c.type === "text")).toBe(true);
    expect(reply.content.map((c) => c.text).join("\n")).toContain("No image in this reply: an error reply cannot hold one.");
  }, 60_000);
});
