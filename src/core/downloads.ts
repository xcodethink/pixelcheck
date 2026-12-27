/**
 * The downloads the pages of one call start, told by their file names.
 * PixelCheck saves none: its browsers refuse them, and here they are
 * cancelled as well.
 */
import type { Download, Page } from "playwright";

import { clipText } from "./error-text.js";
import { removableListeners } from "./removable-listeners.js";

const NAME_MAX_CHARS = 200;
const DOWNLOADS_LISTED = 5;

/** The downloads of a stretch of time. The names are the page's words. */
export interface DownloadReport {
  /** At most the first five. */
  downloads: string[];
  /** Says how many there were, and that none was saved. */
  warning: string;
}

export class Downloads {
  private readonly heard = new Set<Page>();
  private readonly stops: Array<() => void> = [];
  private names: string[] = [];
  private count = 0;

  /** Tell the downloads `page` starts from now on. A page that is listened to already is left at that. */
  listen(page: Page): void {
    if (this.heard.has(page) || typeof page.on !== "function") return;
    this.heard.add(page);
    const listeners = removableListeners(page);
    listeners.on("download", (download: Download) => {
      this.count++;
      if (this.names.length < DOWNLOADS_LISTED) this.names.push(clipText(download.suggestedFilename(), NAME_MAX_CHARS));
      void download.cancel().catch(() => undefined);
    });
    this.stops.push(listeners.removeAll);
  }

  /** The downloads since this was last called; undefined when there were none. */
  taken(): DownloadReport | undefined {
    const { names: downloads, count: n } = this;
    if (n === 0) return undefined;
    this.names = [];
    this.count = 0;
    return {
      downloads,
      warning: n === 1 ? "The page started a download; PixelCheck did not save the file." : `The page started ${n} downloads; PixelCheck did not save the files.`,
    };
  }

  /** Take every listener off again. */
  stop(): void {
    for (const stop of this.stops.splice(0)) stop();
    this.heard.clear();
  }
}
