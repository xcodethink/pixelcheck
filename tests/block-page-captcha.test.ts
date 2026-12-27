/** A CAPTCHA in a frame, a CAPTCHA with a field for its answer, and the reasons given for a blank page. */
import { describe, expect, it } from "vitest";
import type { Page } from "playwright";

import { blankPageOf, blockPageOf, findPageProblem, readSigns, type PageSigns } from "../src/core/block-page.js";

const signs = (over: Partial<PageSigns> = {}): PageSigns => ({
  status: 200,
  text: "",
  textLength: over.text?.length ?? 0,
  captcha: false,
  captchaField: false,
  checkScript: false,
  form: false,
  somethingVisible: true,
  scripts: 1,
  ...over,
});

type Box = { width: number; height: number } | null;
const CHALLENGE = "https://www.google.com/recaptcha/api2/bframe?k=site";

/** A tab whose page answers `answer`, with frames at the given addresses and sizes. */
const tab = (answer: PageSigns, frames: Array<{ url: string; box: Box | Error }> = []): Page =>
  ({
    evaluate: async () => answer,
    frames: () =>
      frames.map(({ url, box }) => ({
        url: () => url,
        frameElement: async () => ({
          boundingBox: async () => {
            if (box instanceof Error) throw box;
            return box;
          },
        }),
      })),
    context: () => ({ browser: () => null }),
  }) as unknown as Page;

const captchaIn = async (...frames: Array<{ url: string; box: Box | Error }>): Promise<boolean | undefined> => (await readSigns(tab(signs(), frames)))?.captcha;
const SHOWN = { width: 304, height: 78 };

describe("a CAPTCHA that a frame shows", () => {
  it("counts once the visitor can see it", async () => {
    expect(await captchaIn({ url: CHALLENGE, box: SHOWN })).toBe(true);
    expect(await captchaIn({ url: "https://shop.example/basket", box: SHOWN })).toBe(false);
  });

  it("does not count when the frame is hidden, tiny, gone, or the kind that never asks anything", async () => {
    const unseen = [
      { url: CHALLENGE, box: null },
      { url: CHALLENGE, box: { width: 304, height: 10 } },
      { url: CHALLENGE, box: { width: 60, height: 78 } },
      { url: CHALLENGE, box: new Error("the frame was removed") },
      { url: `${CHALLENGE}&size=invisible`, box: SHOWN },
    ];
    for (const frame of unseen) expect(await captchaIn(frame), JSON.stringify(frame)).toBe(false);
    expect(await captchaIn(...unseen.slice(0, 4), { url: CHALLENGE, box: SHOWN })).toBe(true);
  });

  it("is reported for a page that has little else", async () => {
    const found = await findPageProblem(tab(signs({ text: "one more step" }), [{ url: CHALLENGE, box: SHOWN }]), { stillLoading: false, consoleErrors: [] });
    expect(found).toEqual({ kind: "captcha", evidence: ["a CAPTCHA on it", "hardly any other content"] });
  });
});

describe("a CAPTCHA with a field for its answer", () => {
  it("is part of a form when there is more to fill in, and in the way when there is not", () => {
    expect(blockPageOf(signs({ captchaField: true, form: true, text: "sign up" }))).toEqual({ kind: "captcha_in_form", evidence: ["a form to fill in"] });
    expect(blockPageOf(signs({ captchaField: true, text: "enter the characters you see" }))).toEqual({
      kind: "captcha",
      evidence: ["a field for the answer to a CAPTCHA", "its text asks to confirm that the visitor is human"],
    });
  });

  it("is not reported on the field alone", () => {
    expect(blockPageOf(signs({ captchaField: true, text: "welcome" }))).toBeUndefined();
  });
});

describe("why a page is blank", () => {
  const blank = signs({ somethingVisible: false });
  const quiet = { stillLoading: false, consoleErrors: [] };

  it("names one script that did not load, and a page the site sent empty", () => {
    const network = { requests: [], failures: [{ resource_type: "script" }] };
    expect(blankPageOf(blank, { ...quiet, network })?.evidence).toEqual(["a script of the page failed to load"]);
    expect(blankPageOf({ ...blank, scripts: 0 }, quiet)?.evidence).toEqual(["the site sent a page without content"]);
  });

  it("does not count a script that is still on its way as one that failed", () => {
    const network = { requests: [{ resource_type: "script", status: null, duration_ms: null }], failures: [] };
    expect(blankPageOf(blank, { ...quiet, stillLoading: true, network })?.evidence).toEqual(["it was still loading"]);
  });

  it("is said of a tab that shows nothing", async () => {
    expect((await findPageProblem(tab(blank), quiet))?.kind).toBe("blank");
    expect(await findPageProblem(tab(signs()), quiet)).toBeUndefined();
  });
});
