/**
 * One masking pass at a time on a page.
 *
 * A pass leaves alone the fields another pass has masked and puts back only
 * its own, so two passes on one page at once let the first put its values
 * back while the second still takes its screenshot. Each pass now has the
 * page to itself from masking until its values are back, the audit
 * recorder's screenshots included.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";

import { maskingSettled, takeMaskingTurn } from "../src/core/masking-turn.js";
import { PageNotAnsweringError } from "../src/core/page-read-limit.js";
import { Recorder } from "../src/core/recorder.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a masking turn", () => {
  it("gives the page to the next pass only once the one holding it lets go", async () => {
    const page = {} as Page;
    const first = await takeMaskingTurn(page);
    let second: (() => void) | undefined;
    void takeMaskingTurn(page).then((release) => (second = release));
    await settle();
    expect(second).toBeUndefined();
    first();
    await vi.waitFor(() => expect(second).toBeDefined());
    second!();
  });

  it("gives the page to one of two passes waiting for the same one", async () => {
    const page = {} as Page;
    const first = await takeMaskingTurn(page);
    const holding: string[] = [];
    const releases: Record<string, () => void> = {};
    for (const name of ["b", "c"]) {
      void takeMaskingTurn(page).then((release) => {
        holding.push(name);
        releases[name] = release;
      });
    }
    first();
    await vi.waitFor(() => expect(holding).toHaveLength(1));
    await settle();
    expect(holding).toHaveLength(1);
    releases[holding[0]!]!();
    await vi.waitFor(() => expect(holding).toHaveLength(2));
    releases[holding[1]!]!();
  });

  it("does not hold other pages", async () => {
    const release = await takeMaskingTurn({} as Page);
    await expect(takeMaskingTurn({} as Page, 50)).resolves.toBeTypeOf("function");
    await expect(maskingSettled({} as Page, 50)).resolves.toBeUndefined();
    release();
  });

  it("gives up after the limit, holding nothing", async () => {
    const page = {} as Page;
    const first = await takeMaskingTurn(page);
    await expect(takeMaskingTurn(page, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    first();
    const next = await takeMaskingTurn(page, 50);
    next();
  });
});

describe("the audit recorder", () => {
  it("takes its screenshot only once another masking pass on the page has put its values back", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "masking-turn-"));
    dirs.push(dir);
    const screenshot = vi.fn(async () => Buffer.from([1, 2, 3]));
    const page = {
      on: () => page,
      screenshot,
      evaluate: async () => undefined,
      waitForTimeout: async () => undefined,
    } as unknown as Page;
    const recorder = new Recorder(page, dir);
    const other = await takeMaskingTurn(page);
    const shot = recorder.screenshot("step", false);
    await settle();
    expect(screenshot).not.toHaveBeenCalled();
    other();
    await shot;
    expect(screenshot).toHaveBeenCalledTimes(1);
    await expect(maskingSettled(page, 50)).resolves.toBeUndefined();
  });
});
