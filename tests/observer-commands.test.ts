/** The dashboard's buttons, and a port that is already taken. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { AgentEventBus } from "../src/agent/events.js";
import { ObserverServer } from "../src/observer/server.js";
import { SessionRegistry } from "../src/observer/session-registry.js";
import { SessionStore } from "../src/observer/session-store.js";

let bus: AgentEventBus;
let server: ObserverServer;
const observer = (port: number) => new ObserverServer({ port, eventBus: bus, sessionStore: new SessionStore("s"), registry: new SessionRegistry("r") });
beforeEach(async () => {
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  bus = new AgentEventBus("s");
  server = observer(0);
  await server.start();
});
afterEach(async () => {
  await server.stop();
  vi.restoreAllMocks();
});

describe("the dashboard", () => {
  it("pauses and resumes the agent, and hands the browser to a person and back", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.boundPort}/?token=${server.token}`);
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    const press = async (command: string, done: () => boolean) => {
      ws.send(JSON.stringify({ command }));
      await vi.waitFor(() => expect(done()).toBe(true));
    };
    const told: string[] = [];
    bus.on("*", (event) => void told.push(event.type));
    try {
      await press("pause", () => bus.paused);
      let went = false;
      const waiting = bus.waitIfPaused().then(() => void (went = true));
      await Promise.resolve();
      expect(went).toBe(false);
      await press("resume", () => !bus.paused);
      await waiting;
      await press("takeover", () => told.includes("takeover:start"));
      await press("release", () => told.includes("takeover:end"));
      expect(told).toEqual(["pause:requested", "pause:resumed", "takeover:start", "takeover:end"]);
    } finally {
      ws.terminate();
    }
  });

  it("whose port another program uses says so, and which option changes it", async () => {
    const second = observer(server.boundPort);
    await expect(second.start()).rejects.toThrow(`Observer port ${server.boundPort} is already in use. Try --observe-port <port> with a different port.`);
  });
});
