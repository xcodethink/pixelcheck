/**
 * Child process for tests/browser-install-unpack.test.ts: installs the
 * headless shell the way the first page call does, from a zip on disk
 * instead of the network. Each download adds a line to the log file, so the
 * test can count them over several processes.
 *
 *   install-probe.ts <zip> <log file>
 */
import * as fs from "node:fs";
import * as https from "node:https";
import { EventEmitter } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";

const [zip, logFile] = process.argv.slice(2) as [string, string];

type Reply = Readable & { statusCode: number; headers: Record<string, string> };
const builtin = createRequire(import.meta.url)("node:https") as { get: typeof https.get };
builtin.get = ((_url: URL, _opts: unknown, cb: (res: Reply) => void) => {
  fs.appendFileSync(logFile, `${process.pid}\n`);
  const body = fs.readFileSync(zip);
  const res = Readable.from([body]) as Reply;
  res.statusCode = 200;
  res.headers = { "content-length": String(body.length) };
  setTimeout(() => cb(res), 50);
  return new EventEmitter();
}) as unknown as typeof https.get;
syncBuiltinESMExports();

const { ensureHeadlessShell } = await import("../../../src/core/browser-install.js");
process.stdout.write(JSON.stringify(await ensureHeadlessShell()));
