/**
 * A SOCKS5 proxy for tests, on 127.0.0.1. It speaks RFC 1928 and RFC 1929,
 * notes every connection it is asked for, and connects to where the test
 * says instead of the address it was given.
 */
import * as net from "node:net";

export interface Socks5ServerOptions {
  /** Ask for this login; without one, take none. */
  login?: { user: string; pass: string };
  /** Where a requested place really is; undefined answers "connection refused". */
  dial?: (host: string, port: number) => { host: string; port: number } | undefined;
  /** Answer every request with this code instead of connecting. */
  answer?: number | ((host: string) => number | undefined);
  /** Take the connection and behave as something else, or as nothing at all. */
  instead?: (socket: net.Socket) => void;
  /** Send every answer one byte at a time. */
  slowly?: boolean;
  /** Bytes sent together with the answer that the connection is open. */
  greeting?: string;
  /** The kind of address in the answer: 1, 3 or 4. */
  boundAs?: 1 | 3 | 4;
}

export interface Socks5Server {
  port: number;
  url: URL;
  /** What it was asked for: `ip4 203.0.113.5:443`, `name example.test:80`, `ip6 2606:4700:0:0:0:0:0:1:443`. */
  asked: string[];
  /** The logins it was given, as `user:pass`. */
  logins: string[];
  close(): Promise<void>;
}

const BOUND: Record<1 | 3 | 4, number[]> = {
  1: [1, 0, 0, 0, 0, 0, 0],
  3: [3, 4, 0x68, 0x6f, 0x73, 0x74, 0, 0],
  4: [4, ...Array<number>(16).fill(0), 0, 0],
};

export async function startSocks5Server(opts: Socks5ServerOptions = {}): Promise<Socks5Server> {
  const asked: string[] = [];
  const logins: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    if (opts.instead) {
      opts.instead(socket);
      return;
    }
    let buffer = Buffer.alloc(0);
    let state: "hello" | "login" | "request" | "open" = "hello";
    const send = (bytes: number[], then?: () => void): void => {
      if (!opts.slowly) {
        socket.write(Buffer.from(bytes), then);
        return;
      }
      const [first, ...rest] = bytes;
      if (first === undefined) then?.();
      else socket.write(Buffer.from([first]), () => setTimeout(() => send(rest, then), 2));
    };
    const open = (host: string, port: number): void => {
      const code = typeof opts.answer === "function" ? opts.answer(host) : opts.answer;
      const place = opts.dial?.(host, port);
      if (code || (!place && !opts.greeting)) {
        send([5, code || 5, 0, 1, 0, 0, 0, 0, 0, 0], () => socket.end());
        return;
      }
      const opened = [5, 0, 0, ...BOUND[opts.boundAs ?? 1], ...Buffer.from(opts.greeting ?? "")];
      if (!place) {
        send(opened);
        return;
      }
      const remote = net.connect(place, () => {
        send(opened, () => {
          socket.pipe(remote);
          remote.pipe(socket);
        });
      });
      sockets.add(remote);
      remote.on("error", () => socket.destroy());
      remote.on("close", () => sockets.delete(remote));
    };
    const next = (): void => {
      if (state === "hello" && buffer.length >= 2 && buffer.length >= 2 + buffer[1]!) {
        const methods = [...buffer.subarray(2, 2 + buffer[1]!)];
        buffer = buffer.subarray(2 + buffer[1]!);
        const wanted = opts.login ? 2 : 0;
        if (!methods.includes(wanted)) {
          send([5, 0xff], () => socket.end());
          return;
        }
        state = opts.login ? "login" : "request";
        send([5, wanted]);
      } else if (state === "login" && buffer.length >= 2) {
        const user = buffer.subarray(2, 2 + buffer[1]!).toString();
        const at = 2 + buffer[1]!;
        if (buffer.length < at + 1 || buffer.length < at + 1 + buffer[at]!) return;
        const pass = buffer.subarray(at + 1, at + 1 + buffer[at]!).toString();
        buffer = buffer.subarray(at + 1 + buffer[at]!);
        logins.push(`${user}:${pass}`);
        const ok = user === opts.login!.user && pass === opts.login!.pass;
        state = "request";
        send([1, ok ? 0 : 1], ok ? undefined : () => socket.end());
      } else if (state === "request" && buffer.length >= 5) {
        const kind = buffer[3];
        const length = kind === 1 ? 4 : kind === 4 ? 16 : buffer[4]! + 1;
        if (buffer.length < 4 + length + 2) return;
        const at = buffer.subarray(4, 4 + length);
        const port = buffer.readUInt16BE(4 + length);
        buffer = buffer.subarray(4 + length + 2);
        const host =
          kind === 1 ? [...at].join(".") : kind === 3 ? at.subarray(1).toString() : Array.from({ length: 8 }, (_, i) => at.readUInt16BE(i * 2).toString(16)).join(":");
        asked.push(`${kind === 1 ? "ip4" : kind === 3 ? "name" : "ip6"} ${host}:${port}`);
        state = "open";
        // What the client says next belongs to the place it asked for.
        socket.off("data", take);
        socket.pause();
        open(host, port);
      }
    };
    const take = (bytes: Buffer): void => {
      buffer = Buffer.concat([buffer, bytes]);
      next();
    };
    socket.on("data", take);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    url: new URL(`socks5://127.0.0.1:${port}`),
    asked,
    logins,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
