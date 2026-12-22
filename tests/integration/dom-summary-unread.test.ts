/**
 * What the DOM summary says about the parts of a page it does not read.
 *
 * The summary walks the page's own document. It does not enter frames or
 * shadow roots, so a page whose content sits inside an iframe or a web
 * component used to get a summary that read as if that content was not
 * there: no headings, `[Interactive Elements] (none)`, no text. The summary
 * now counts the visible frames, open shadow roots and custom elements that
 * show content it cannot reach, and says those parts are not included.
 *
 * The collection runs inside `page.evaluate`, so only a real browser can
 * show whether it works.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";

import { extractDomSummary } from "../../src/agent/dom-summary.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

async function outlineOf(html: string): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.setContent(html);
    return (await extractDomSummary(page, 50, 5000)).outline;
  } finally {
    await page.close();
  }
}

const FRAME = `<iframe srcdoc="<h1>Inside</h1><button>Pay</button>" style="width:300px;height:150px"></iframe>`;

describe("parts of the page the summary does not read", () => {
  it("says a visible frame is not read instead of reporting no controls", async () => {
    const outline = await outlineOf(`<h1>Checkout</h1>${FRAME}`);
    expect(outline).toContain("[Not Read]");
    expect(outline).toContain("inside 1 frame are not in this summary");
    expect(outline).toContain("[Interactive Elements] (none outside the parts listed under [Not Read])");
    expect(outline).not.toContain("Inside");
  });

  it("counts several frames", async () => {
    const outline = await outlineOf(`${FRAME}${FRAME}<button>Here</button>`);
    expect(outline).toContain("inside 2 frames are not in this summary");
    expect(outline).toContain("[Interactive Elements] (1)");
  });

  it("does not count frames that are hidden or have no size", async () => {
    const outline = await outlineOf(`
      <iframe srcdoc="x" style="display:none"></iframe>
      <iframe srcdoc="x" style="width:0;height:0;border:0"></iframe>
      <iframe srcdoc="x" style="visibility:hidden;width:300px;height:150px"></iframe>
      <p>Hello</p>
    `);
    expect(outline).not.toContain("[Not Read]");
    expect(outline).toContain("[Interactive Elements] (none)");
  });

  it("says an open shadow root is not read", async () => {
    const outline = await outlineOf(`
      <x-card id="card"></x-card>
      <script>
        const root = document.getElementById("card").attachShadow({ mode: "open" });
        root.innerHTML = "<h2>Card title</h2><button>Open</button>";
      </script>
    `);
    expect(outline).toContain("inside 1 shadow root are not in this summary");
    expect(outline).not.toContain("custom element");
    expect(outline).not.toContain("Card title");
  });

  it("says a custom element whose content cannot be read is probably a closed shadow root", async () => {
    const outline = await outlineOf(`
      <x-locked id="locked"></x-locked>
      <script>
        const root = document.getElementById("locked").attachShadow({ mode: "closed" });
        root.innerHTML = "<button>Secret</button>";
      </script>
    `);
    expect(outline).toContain(
      "inside 1 custom element whose content cannot be read (probably a closed shadow root) are not in this summary",
    );
  });

  it("lists every kind together", async () => {
    const outline = await outlineOf(`
      ${FRAME}
      <x-open id="o"></x-open>
      <x-closed id="c"></x-closed>
      <script>
        document.getElementById("o").attachShadow({ mode: "open" }).innerHTML = "<p>open</p>";
        document.getElementById("c").attachShadow({ mode: "closed" }).innerHTML = "<p>closed</p>";
      </script>
    `);
    expect(outline).toContain(
      "inside 1 frame, 1 shadow root, 1 custom element whose content cannot be read (probably a closed shadow root) are not in this summary",
    );
  });

  it("counts an open shadow root whose host has display: contents", async () => {
    const outline = await outlineOf(`
      <x-wrap id="w" style="display:contents"></x-wrap>
      <script>
        document.getElementById("w").attachShadow({ mode: "open" }).innerHTML =
          "<div style='width:200px;height:40px'>Wrapped</div>";
      </script>
    `);
    expect(outline).toContain("inside 1 shadow root are not in this summary");
  });

  it("measures a display: contents host by its root's own text and by nested display: contents hosts", async () => {
    const outline = await outlineOf(`
      <x-text id="t" style="display:contents"></x-text>
      <x-outer id="o" style="display:contents"></x-outer>
      <script>
        document.getElementById("t").attachShadow({ mode: "open" }).textContent = "Text placed straight in the root";
        const outer = document.getElementById("o").attachShadow({ mode: "open" });
        outer.innerHTML = "<span style='display:contents'></span>";
        outer.firstChild.attachShadow({ mode: "open" }).innerHTML = "<button>Go</button>";
      </script>
    `);
    expect(outline).toContain("inside 2 shadow roots are not in this summary");
  });

  it("does not count a display: contents host whose content its parent clips away", async () => {
    const outline = await outlineOf(`
      <div style="width:200px;height:0;overflow:hidden"><x-gone id="g" style="display:contents"></x-gone></div>
      <p>Hello</p>
      <script>
        document.getElementById("g").attachShadow({ mode: "open" }).innerHTML = "<button>Go</button>";
      </script>
    `);
    expect(outline).not.toContain("[Not Read]");
  });

  it("counts a closed host whose only children are hidden", async () => {
    const outline = await outlineOf(`
      <x-a id="a"><div hidden>Later</div></x-a>
      <x-b id="b"><span style="display:none">Later</span></x-b>
      <script>
        for (const id of ["a", "b"]) {
          document.getElementById(id).attachShadow({ mode: "closed" }).innerHTML = "<button>Go</button>";
        }
      </script>
    `);
    expect(outline).toContain(
      "inside 2 custom elements whose content cannot be read (probably a closed shadow root) are not in this summary",
    );
  });

  it("counts a closed host with only whitespace or a comment between its tags", async () => {
    const outline = await outlineOf(`
      <x-a id="a">
      </x-a>
      <x-b id="b"><!-- slot --></x-b>
      <script>
        for (const id of ["a", "b"]) {
          document.getElementById(id).attachShadow({ mode: "closed" }).innerHTML = "<button>Go</button>";
        }
      </script>
    `);
    expect(outline).toContain(
      "inside 2 custom elements whose content cannot be read (probably a closed shadow root) are not in this summary",
    );
  });

  it("counts a closed host whose only children are elements that do not render", async () => {
    const outline = await outlineOf(`
      <x-a id="a"><style>p { color: red }</style></x-a>
      <x-b id="b"><template><p>Later</p></template></x-b>
      <x-c id="c"><script type="application/json">{}</script></x-c>
      <script>
        for (const id of ["a", "b", "c"]) {
          document.getElementById(id).attachShadow({ mode: "closed" }).innerHTML = "<button>Go</button>";
        }
      </script>
    `);
    expect(outline).toContain(
      "inside 3 custom elements whose content cannot be read (probably a closed shadow root) are not in this summary",
    );
  });

  it("does not count frames past the page's edge or clipped away by an ancestor", async () => {
    const outline = await outlineOf(`
      <iframe srcdoc="x" style="position:absolute;left:-9999px;width:300px;height:150px"></iframe>
      <div style="height:0;overflow:hidden"><iframe srcdoc="x" style="width:300px;height:150px"></iframe></div>
      <p>Hello</p>
    `);
    expect(outline).not.toContain("[Not Read]");
  });

  it("does not count a 0×0 frame that keeps the browser's default border", async () => {
    const outline = await outlineOf(`<iframe srcdoc="x" style="width:0;height:0"></iframe><p>Hello</p>`);
    expect(outline).not.toContain("[Not Read]");
  });

  it("adds nothing to a page that has no frames or shadow roots", async () => {
    const outline = await outlineOf(`<h1>Plain</h1><p>Text only.</p><my-tag>light content</my-tag>`);
    expect(outline).not.toContain("[Not Read]");
    expect(outline).toContain("[Interactive Elements] (none)");
  });
});
