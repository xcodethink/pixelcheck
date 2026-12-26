/**
 * A stand-in for the browser of a session, for tests of who gets a session
 * and what they are told. tests/integration/ runs the same code with Chromium.
 */
import { EventEmitter } from "node:events";
import type { Cookie } from "playwright";

import type { PageSigns } from "../../src/core/block-page.js";
import type { SessionBrowser, SessionLaunch } from "../../src/core/session/launch.js";
import type { StorageChange } from "../../src/core/session/saved-login.js";

export const tick = (ms = 5): Promise<unknown> => new Promise((r) => setTimeout(r, ms));

export class FakePage extends EventEmitter {
  address = "about:blank";
  closed = false;
  viewport: unknown;
  constructor(private readonly context: FakeContext) {
    super();
  }
  url() {
    return this.address;
  }
  isClosed() {
    return this.closed;
  }
  mainFrame() {
    return {};
  }
  async goto(url: string) {
    this.address = url;
  }
  /** Runs a script that does not return. */
  stuck = false;
  async setViewportSize(size: unknown) {
    this.viewport = size;
  }
  /** What it looks like to the search for a block page. */
  signs: PageSigns | undefined;
  async evaluate() {
    return this.stuck ? new Promise(() => undefined) : (this.signs ?? 0);
  }
  frames() {
    return [];
  }
  viewportSize() {
    return this.viewport ?? null;
  }
  html = "";
  async setContent(html: string) {
    this.html = html;
  }
  async title() {
    return /<title>(.*?)<\/title>/.exec(this.html)?.[1] ?? "";
  }
  async bringToFront() {
    this.context.front = this;
  }
  openedBy: FakePage | null = null;
  async opener() {
    return this.openedBy;
  }
  async close() {
    this.closed = true;
    this.context.tabs.delete(this);
    this.emit("close");
  }
}

export class FakeContext extends EventEmitter {
  tabs = new Set<FakePage>();
  /** The tab a person would see. */
  front: FakePage | undefined;
  jar: Array<Partial<Cookie>> = [];
  async cookies() {
    return this.jar;
  }
  async addCookies(cookies: Array<Partial<Cookie>>) {
    this.jar.push(...cookies);
  }
  constructor() {
    super();
    this.tabs.add(new FakePage(this));
  }
  pages() {
    return [...this.tabs];
  }
  async newPage() {
    const page = new FakePage(this);
    this.tabs.add(page);
    this.emit("page", page);
    return page;
  }
}

export class FakeBrowser implements SessionBrowser {
  readonly fake = new FakeContext();
  readonly context = this.fake as never;
  readonly process = null;
  hung = false;
  closeTakesMs = 0;
  /** It does not close and has to be killed. */
  killed = false;
  /** Says that a page has stored something. */
  stored: ((change: StorageChange) => void) | undefined;
  closedWith: number | undefined;
  private gone: Array<() => void> = [];
  constructor(readonly launch: SessionLaunch) {}
  ping(): Promise<void> {
    return this.hung ? new Promise(() => undefined) : Promise.resolve();
  }
  async close(graceMs: number) {
    this.closedWith = graceMs;
    if (this.closeTakesMs) await tick(this.closeTakesMs);
    this.disappear();
    return !this.killed;
  }
  async watchStorage(_page: unknown, changed: (change: StorageChange) => void) {
    this.stored = changed;
  }
  onGone(listener: () => void) {
    this.gone.push(listener);
  }
  /** What a crash looks like from here. */
  disappear() {
    for (const listener of this.gone.splice(0)) listener();
  }
}
