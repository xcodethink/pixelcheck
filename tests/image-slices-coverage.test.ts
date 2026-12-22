/**
 * The slices of a tall page cover every row of it.
 *
 * A tall page goes to the vision model as a small thumbnail plus up to 8
 * slices, and the prompt tells the model the slices are one continuous
 * page. Past about 11,200 px the slices were spread out at their normal
 * height, which left gaps between them: a 16,000 px page was 70% covered
 * and a 30,000 px page 37%, so whatever sat in a gap was only in the
 * thumbnail, too small to read. The slices are now made taller instead, so
 * they still cover the whole page.
 */

import { describe, it, expect } from "vitest";
import sharp from "sharp";

import { compressForVisionMulti, sliceRegions } from "../src/core/image.js";

/** Rows of the page that no slice covers, as [from, to) ranges. */
function gaps(height: number, regions: Array<{ top: number; height: number }>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let covered = 0;
  for (const r of [...regions].sort((a, b) => a.top - b.top)) {
    if (r.top > covered) out.push([covered, r.top]);
    covered = Math.max(covered, r.top + r.height);
  }
  if (covered < height) out.push([covered, height]);
  return out;
}

describe("where the slices of a tall page fall", () => {
  it.each([1700, 5000, 9200, 11200, 11201, 16000, 30000, 100000])(
    "a %i px page is covered with no gap, in at most 8 slices",
    (height) => {
      const regions = sliceRegions(height);
      expect(regions.length).toBeGreaterThan(0);
      expect(regions.length).toBeLessThanOrEqual(8);
      expect(gaps(height, regions)).toEqual([]);
      for (const r of regions) {
        expect(r.top).toBeGreaterThanOrEqual(0);
        expect(r.top + r.height).toBeLessThanOrEqual(height);
      }
      expect(regions.at(-1)!.top + regions.at(-1)!.height).toBe(height);
    },
  );

  it("keeps slices at 1400 px while 8 of them are enough", () => {
    for (const r of sliceRegions(9200)) expect(r.height).toBe(1400);
  });
});

/**
 * A page made of 250 px bands, each with its own colour: band `i` has red
 * `(i % 8) * 32 + 16`, green `(floor(i / 8) % 8) * 32 + 16` and blue
 * `(floor(i / 64) % 8) * 32 + 16`. The colours are far enough apart that a slice shows which bands it holds even after
 * it was scaled down and compressed.
 */
const BAND = 250;

async function bandedPage(height: number): Promise<{ png: Buffer; bands: number }> {
  const width = 200;
  const bands = Math.ceil(height / BAND);
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const i = Math.floor(y / BAND);
    const r = (i % 8) * 32 + 16;
    const g = (Math.floor(i / 8) % 8) * 32 + 16;
    const b = (Math.floor(i / 64) % 8) * 32 + 16;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return { png, bands };
}

/** The band numbers seen down the middle of an image. */
async function bandsSeen(base64: string): Promise<Set<number>> {
  const { data, info } = await sharp(Buffer.from(base64, "base64"))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const seen = new Set<number>();
  const x = Math.floor(info.width / 2);
  for (let y = 0; y < info.height; y++) {
    const o = (y * info.width + x) * info.channels;
    const r = Math.round((data[o]! - 16) / 32);
    const g = Math.round((data[o + 1]! - 16) / 32);
    const b = Math.round((data[o + 2]! - 16) / 32);
    if ([r, g, b].every((c) => c >= 0 && c < 8)) seen.add(b * 64 + g * 8 + r);
  }
  return seen;
}

describe("what the vision model is sent for a tall page", () => {
  it.each([16000, 30000])(
    "every band of a %i px page is in at least one slice",
    async (height) => {
      const { png, bands } = await bandedPage(height);
      const images = await compressForVisionMulti(png);
      expect(images.length).toBeGreaterThan(2);
      const seen = new Set<number>();
      for (const img of images.slice(1)) for (const b of await bandsSeen(img.base64)) seen.add(b);
      const missing = Array.from({ length: bands }, (_, i) => i).filter((i) => !seen.has(i));
      expect(missing).toEqual([]);
    },
    60_000,
  );
});
