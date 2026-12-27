/**
 * The closed shadow roots of a page. Its scripts, and so Playwright's
 * `evaluate`, cannot get into one; the browser's developer protocol can.
 *
 * Only Chromium has that protocol. In another browser none is found.
 */
import type { CDPSession, Frame, Page } from "playwright";

/** What the protocol says about a node, as far as it is used here. */
interface DomNode {
  nodeName: string;
  backendNodeId: number;
  shadowRootType?: "user-agent" | "open" | "closed";
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

export interface ClosedRoot {
  /** Run `fn` in the page, with the root as `arg.root`. */
  call<A extends object, R>(fn: (arg: A & { root?: ParentNode }) => R, arg: A): Promise<R>;
}

export interface ClosedRoots {
  roots: ClosedRoot[];
  /** Let go of the browser. The roots cannot be used after that. */
  done(): Promise<void>;
}

const FIELDS: ReadonlySet<string> = new Set(["INPUT", "TEXTAREA"]);
/** What the objects the browser keeps for a connection are called together. */
const ROOTS = "pixelcheck-closed-roots";

/** The closed roots under `node` that have a text field in them, by the number the protocol gives each. */
function closedRootsWithFields(node: DomNode, found: Set<number>, within?: number): void {
  if (within !== undefined && FIELDS.has(node.nodeName.toUpperCase())) found.add(within);
  for (const child of [...(node.children ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) closedRootsWithFields(child, found, within);
  for (const root of node.shadowRoots ?? []) {
    if (root.shadowRootType !== "user-agent") closedRootsWithFields(root, found, root.shadowRootType === "closed" ? root.backendNodeId : within);
  }
}

/** How many text fields the browser knows of in the documents of `cdp`. */
async function countFields(cdp: CDPSession): Promise<number> {
  // The search works only after the document was asked for.
  await cdp.send("DOM.getDocument", { depth: 0 });
  let count = 0;
  for (const query of ["<input>", "<textarea>"]) {
    const { searchId, resultCount } = await cdp.send("DOM.performSearch", { query });
    count += resultCount;
    await cdp.send("DOM.discardSearchResults", { searchId });
  }
  return count;
}

/** Kept as long as the page: when a connection to it ends, a page that was taken offline is told that it is online again. */
const connections = new WeakMap<Page | Frame, CDPSession>();

async function connect(page: Page, target: Page | Frame): Promise<CDPSession | undefined> {
  const kept = connections.get(target);
  try {
    await kept?.send("DOM.enable");
    if (kept) return kept;
  } catch {
    // The frame has gone to another process.
    connections.delete(target);
  }
  try {
    const cdp = await page.context().newCDPSession(target);
    connections.set(target, cdp);
    await cdp.send("DOM.enable");
    return cdp;
  } catch {
    // Another browser than Chromium, or a frame that the connection of the page around it reaches.
    return undefined;
  }
}

/** Until it is used again, the browser tells it nothing and keeps nothing for it. */
async function rest(cdp: CDPSession): Promise<void> {
  await Promise.allSettled([cdp.send("Runtime.releaseObjectGroup", { objectGroup: ROOTS }), cdp.send("DOM.disable")]);
}

/**
 * The closed roots of `page`, and of the frames in it, that have a text
 * field. `fieldsSeen` is how many fields the page's own scripts can see:
 * when the browser knows of no more, there is no such root, and the whole
 * document need not be read, which takes long for a large one.
 */
export async function findClosedRoots(page: Page, fieldsSeen: number): Promise<ClosedRoots> {
  const sessions: CDPSession[] = [];
  const done = async (): Promise<void> => void (await Promise.all(sessions.map(rest)));
  const main = typeof page.context === "function" ? await connect(page, page) : undefined;
  if (!main) return { roots: [], done };
  sessions.push(main);
  try {
    for (const frame of page.frames()) {
      const cdp = frame === page.mainFrame() ? undefined : await connect(page, frame);
      if (cdp) sessions.push(cdp);
    }
    const counts = await Promise.all(sessions.map(countFields));
    if (counts.reduce((a, b) => a + b, 0) <= fieldsSeen) return { roots: [], done };
    const roots = await Promise.all(
      sessions.map(async (cdp) => {
        const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
        const found = new Set<number>();
        closedRootsWithFields(root as DomNode, found);
        return Promise.all([...found].map((backendNodeId) => closedRoot(cdp, backendNodeId)));
      }),
    );
    return { roots: roots.flat(), done };
  } catch (err) {
    await done();
    throw err;
  }
}

async function closedRoot(cdp: CDPSession, backendNodeId: number): Promise<ClosedRoot> {
  const { object } = await cdp.send("DOM.resolveNode", { backendNodeId, objectGroup: ROOTS });
  return {
    call: async <A extends object, R>(fn: (arg: A & { root?: ParentNode }) => R, arg: A): Promise<R> => {
      const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: `function (arg) { arg.root = this; return (${fn.toString()})(arg); }`,
        arguments: [{ value: arg }],
        returnByValue: true,
      });
      if (exceptionDetails) throw new Error(`a function failed in a closed shadow root: ${exceptionDetails.text}`);
      return result.value as R;
    },
  };
}
