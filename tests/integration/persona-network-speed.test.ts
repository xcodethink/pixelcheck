/**
 * A page opened as a persona on a slow network really loads slowly.
 *
 * The bundled 3G personas opened a 1 MB page as fast as a call without a
 * persona. Measured here with a real browser, through the tools' handlers
 * and the bundled personas.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";

import { actTool } from "../../src/mcp/tools/act.js";
import { seeTool } from "../../src/mcp/tools/see.js";
import { textOf } from "../helpers/reply-text.js";

/** 1.6 Mbps down. */
const SLOW = "vn-vietnamese-free-mobile";

let server: http.Server;
let base: string;
let home: string;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "persona-speed-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  const script = Buffer.concat([Buffer.from("/*"), Buffer.alloc(1_000_000, "x"), Buffer.from("*/")]);
  server = http.createServer((req, res) => {
    if (req.url === "/big.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(script);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end('<!doctype html><title>Big</title><h1>Big</h1><script src="/big.js"></script>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
});

/** How long the page took to its load event, as the reply's diagnostics have it. */
async function loadMs(tool: typeof seeTool, args: Record<string, unknown>): Promise<number> {
  const res = await tool.handler({ url: base, diagnostics: "full", include_dom: false, full_page: false, ...args });
  const reply = JSON.parse(textOf(res.content[0])) as {
    status: string;
    persona_id: string;
    diagnostics: { performance: { load_ms: number } };
  };
  expect(reply.status).toBe("ok");
  if (args.persona) expect(reply.persona_id).toBe(args.persona);
  return reply.diagnostics.performance.load_ms;
}

describe("a persona on a slow network", () => {
  for (const [name, tool, extra] of [
    ["see", seeTool, {}],
    ["act", actTool, { steps: [] }],
  ] as const) {
    it(`loads a 1 MB page more than three times slower in ${name}, and not with network_profile "none"`, async () => {
      const plain = await loadMs(tool, extra);
      const slow = await loadMs(tool, { ...extra, persona: SLOW });
      const off = await loadMs(tool, { ...extra, persona: SLOW, network_profile: "none" });
      expect(slow).toBeGreaterThan(3 * plain);
      // 1 MB at 1.6 Mbps is about 4.8 s.
      expect(slow).toBeGreaterThan(4000);
      expect(off).toBeLessThan(slow / 3);
    }, 90_000);
  }
});
