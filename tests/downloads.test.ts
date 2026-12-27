/**
 * The downloads a call tells of (src/core/downloads.ts). That each browser
 * tells of one is tested in tests/integration/other-browsers.test.ts.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { Downloads } from "../src/core/downloads.js";

const download = (name: string) => ({ suggestedFilename: () => name, cancel: vi.fn(async () => undefined) });

describe("Downloads", () => {
  it("tells of each once, by its name, and cancels it", () => {
    const page = new EventEmitter();
    const downloads = new Downloads();
    downloads.listen(page as never);
    // A tab of a call is offered again when the call begins its steps.
    downloads.listen(page as never);
    expect(downloads.taken()).toBeUndefined();
    const file = download("a.csv");
    page.emit("download", file);
    expect(file.cancel).toHaveBeenCalledTimes(1);
    expect(downloads.taken()).toEqual({ downloads: ["a.csv"], warning: "The page started a download; PixelCheck did not save the file." });
    expect(downloads.taken()).toBeUndefined();
  });

  it("names five at most and counts all, short names only", () => {
    const [one, other] = [new EventEmitter(), new EventEmitter()];
    const downloads = new Downloads();
    for (const page of [one, other]) downloads.listen(page as never);
    for (let i = 0; i < 4; i++) one.emit("download", download(`${i}.csv`));
    for (let i = 4; i < 7; i++) other.emit("download", download("x".repeat(500)));
    const told = downloads.taken()!;
    expect(told.downloads).toHaveLength(5);
    expect(told.downloads[4]!.length).toBeLessThanOrEqual(200);
    expect(told.warning).toBe("The page started 7 downloads; PixelCheck did not save the files.");
  });

  it("leaves nothing on a page that stays open after the call", () => {
    const page = new EventEmitter();
    const downloads = new Downloads();
    downloads.listen(page as never);
    downloads.stop();
    expect(page.eventNames()).toEqual([]);
  });
});
