/**
 * A SOCKS5 proxy whose answers do not make sense, at every step of the
 * conversation: each is named as what it is, and nothing is taken for an
 * open connection.
 */
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { connectThroughSocks5, NOT_SOCKS5, SOCKS5_OTHER_LOGIN } from "../src/core/net-guard/socks5.js";
import { startSocks5Server, type Socks5Server } from "./fixtures/socks5-server.js";

const servers: Socks5Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const LOGIN = { user: "someone", pass: "secret" };

/** Ask a proxy that sends `answers`, one after each thing it is told, for `host`. */
async function asked(answers: Array<number[] | "end">, { login, host = "93.184.216.34" }: { login?: typeof LOGIN; host?: string } = {}): Promise<string> {
  const server = await startSocks5Server({
    instead: (socket: net.Socket) => {
      const left = [...answers];
      socket.on("data", () => {
        const next = left.shift();
        if (next === "end") socket.end();
        else if (next) socket.write(Buffer.from(next));
      });
    },
  });
  servers.push(server);
  return connectThroughSocks5({ host: "127.0.0.1", port: server.port }, login, { host, port: 443 }, 5_000).then(
    (socket) => {
      socket.destroy();
      return "open";
    },
    (err: Error) => err.message,
  );
}

const HELLO = [5, 0];
const OPEN = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0];

describe("a SOCKS5 proxy", () => {
  it("opens when every answer is as it should be", async () => {
    expect(await asked([HELLO, OPEN])).toBe("open");
    expect(await asked([[5, 2], [1, 0], OPEN], { login: LOGIN })).toBe("open");
  });

  it.each<[string, Array<number[] | "end">, typeof LOGIN | undefined, string]>([
    ["picks a login nobody offered, with none set", [[5, 7]], undefined, NOT_SOCKS5],
    ["picks a login nobody offered, with one set", [[5, 7]], LOGIN, NOT_SOCKS5],
    ["takes none of the logins offered", [[5, 0xff]], LOGIN, SOCKS5_OTHER_LOGIN],
    ["answers the request in another version", [HELLO, [4, 0, 0, 1]], undefined, NOT_SOCKS5],
    ["answers with a kind of address there is not", [HELLO, [5, 0, 0, 9, 0, 0]], undefined, NOT_SOCKS5],
    ["ends in the middle of its answer", [HELLO, "end"], undefined, "the proxy closed the connection"],
  ])("that %s is not used", async (_what, answers, login, reason) => {
    expect(await asked(answers, { login })).toBe(reason);
  });

  it("is not given a name longer than the protocol can carry", async () => {
    expect(await asked([HELLO, OPEN], { host: `${"n".repeat(256)}.test` })).toBe("cannot be given a name of more than 255 bytes");
  });
});
