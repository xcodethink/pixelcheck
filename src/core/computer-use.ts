import type { Page } from "playwright";
import { getAnthropicClient, estimateCost } from "./llm.js";
import { chargedCall } from "./charged-call.js";
import { whyNoAnswer } from "./model-request.js";
import { needsComputerToolset } from "./models.js";

/**
 * Playwright-backed Claude Computer Use loop.
 *
 * Anthropic's reference uses Xvfb + a Linux desktop. We replace that with
 * Playwright primitives so we get:
 *   - real Chromium (vs. Xvfb desktop)
 *   - same browser context as the rest of the audit (cookies, localStorage)
 *   - no Docker requirement
 *   - lightning-fast screenshots vs X11 grabs
 *
 * Coordinate scaling: Anthropic's vision pipeline downscales any image to
 * max 1568px long edge / ~1.15M pixels. We resize screenshots before sending
 * AND scale Claude's returned coordinates back up to the real viewport.
 */

const BETA_HEADER = "computer-use-2025-11-24";
const TOOL_TYPE = "computer_20251124";

/** What the newer models take in its place, without a beta header (see `needsComputerToolset`). */
const TOOLSET_TYPE = "computer_toolset_20260801";
/** The answer the toolset prescribes for each call after one that failed in the same reply. */
const NOT_EXECUTED = "Not executed: an earlier computer action in this turn failed.";
/** The most presses one `key` call may ask for. */
const MAX_KEY_REPEAT = 100;

const MAX_LONG_EDGE = 1568;
const MAX_PIXELS = 1_150_000;

export interface ComputerUseOptions {
  page: Page;
  task: string;
  model: string;
  maxIterations?: number;
  systemPrompt?: string;
  /**
   * Values for `%name%` placeholders in `task`. The model is sent only the
   * placeholders; one in the text it types is replaced with its value as
   * the text is typed.
   */
  variables?: Record<string, string>;
  /**
   * Added to as each model call is paid for, so a caller still knows what
   * was spent when the task throws part-way through.
   */
  spent?: { value: number };
}

export interface ComputerUseResult {
  finalText: string;
  iterations: number;
  costUsd: number;
  history: Array<{ role: string; summary: string }>;
  /**
   * True when the loop stopped because it used all its turns while the
   * model still had actions to take, so the task is not known to be done.
   * False when the model ended the task itself.
   */
  reachedLimit: boolean;
}

interface AnyContentBlock {
  type: string;
  // tool_use
  id?: string;
  name?: string;
  /** On a call to the toolset; `name` is then the action. */
  toolset_name?: string;
  input?: Record<string, unknown>;
  // text
  text?: string;
}

type ResultContent = Array<
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: "image/png"; data: string } }
>;

/** The page the actions go to, and what is remembered between two of them. */
interface Screen {
  page: Page;
  /** From the page's pixels to those of the screenshots the model is sent. */
  scale: number;
  scaledWidth: number;
  scaledHeight: number;
  variables: Record<string, string>;
  /** Where the task last put the cursor, in the page's pixels. */
  cursor?: [number, number];
}

function getScaleFactor(width: number, height: number): number {
  const longEdge = Math.max(width, height);
  const totalPixels = width * height;
  const longEdgeScale = MAX_LONG_EDGE / longEdge;
  const totalPixelsScale = Math.sqrt(MAX_PIXELS / totalPixels);
  return Math.min(1.0, longEdgeScale, totalPixelsScale);
}

/**
 * Run an autonomous Computer Use task against the given Playwright page.
 *
 * The function:
 *  1. Captures viewport size
 *  2. Loops: send screenshot + history → Claude → execute returned action
 *  3. Stops on no-tool-use response, error, or max iterations
 *
 * Throws when a reply ends the task without the model having ended it: it
 * declined, or was cut off.
 */
export async function runComputerUseTask(
  opts: ComputerUseOptions,
): Promise<ComputerUseResult> {
  const client = getAnthropicClient();
  const page = opts.page;
  const maxIter = opts.maxIterations ?? 15;

  const viewport = page.viewportSize();
  if (!viewport) {
    throw new Error("Page has no viewport — Computer Use requires fixed viewport.");
  }
  const realWidth = viewport.width;
  const realHeight = viewport.height;
  const scale = getScaleFactor(realWidth, realHeight);
  const scaledWidth = Math.floor(realWidth * scale);
  const scaledHeight = Math.floor(realHeight * scale);

  const toolset = needsComputerToolset(opts.model);
  const tools = toolset
    ? [{ type: TOOLSET_TYPE, configs: { zoom: { enabled: false } } }]
    : [
        {
          type: TOOL_TYPE,
          name: "computer",
          display_width_px: scaledWidth,
          display_height_px: scaledHeight,
          display_number: 1,
        },
      ];

  const variables = opts.variables ?? {};
  const screen: Screen = { page, scale, scaledWidth, scaledHeight, variables };
  const names = Object.keys(variables);

  // Build initial messages: a screenshot kickoff + the task description.
  const messages: Array<{
    role: "user" | "assistant";
    content: unknown;
  }> = [
    {
      role: "user",
      content:
        names.length === 0
          ? opts.task
          : `${opts.task}\n\nThese placeholders stand for values you are not shown: ${names
              .map((n) => `%${n}%`)
              .join(", ")}. To enter one, type the placeholder exactly as written, percent signs included; it is replaced with its value as it is typed.`,
    },
  ];

  let totalCost = 0;
  let finalText = "";
  const history: Array<{ role: string; summary: string }> = [];

  for (let iter = 0; iter < maxIter; iter++) {
    // Cast the SDK to a permissive shape because the computer tools evolve
    // faster than its types.
    type Create = (args: Record<string, unknown>) => Promise<{
      content: AnyContentBlock[];
      stop_reason?: string;
      stop_details?: unknown;
      usage: { input_tokens: number; output_tokens: number };
    }>;
    const c = client as unknown as { messages: { create: Create }; beta: { messages: { create: Create } } };

    const { response } = await chargedCall(
      {
        model: opts.model,
        max_tokens: 4096,
        system:
          opts.systemPrompt ??
          "You are an expert QA engineer auditing a web product. After each step, take a screenshot and verify the outcome before continuing.",
        tools,
        messages,
        ...(toolset ? {} : { betas: [BETA_HEADER] }),
      },
      (request) => (toolset ? c.messages.create(request) : c.beta.messages.create(request)),
      (usage) => {
        const usd = estimateCost(opts.model, usage.input_tokens, usage.output_tokens);
        totalCost += usd;
        if (opts.spent) opts.spent.value += usd;
      },
    );

    const noAnswer = whyNoAnswer(response);
    if (noAnswer) throw new Error(`Computer use stopped before the task was done. ${noAnswer}`);

    const content = response.content;
    messages.push({ role: "assistant", content });

    // Collect text + tool uses
    const toolUses = content.filter((b) => b.type === "tool_use");
    const textBlocks = content.filter((b) => b.type === "text");
    if (textBlocks.length > 0) {
      finalText = textBlocks.map((b) => b.text ?? "").join("\n");
      history.push({ role: "assistant", summary: finalText.slice(0, 200) });
    }

    if (toolUses.length === 0) {
      if (response.stop_reason === "max_tokens") {
        throw new Error("Computer use stopped before the task was done. The model reached the length limit of its reply before it chose an action.");
      }
      // Done
      return { finalText, iterations: iter + 1, costUsd: totalCost, history, reachedLimit: false };
    }

    // Execute each tool use sequentially
    const toolResults: Array<{
      type: "tool_result";
      tool_use_id: string;
      toolset_name?: string;
      content: ResultContent;
      is_error?: boolean;
    }> = [];
    let failed = false;

    for (const tu of toolUses) {
      const input = tu.input ?? {};
      const action = toolset ? tu.name : (input.action as string | undefined);
      const of = {
        type: "tool_result" as const,
        tool_use_id: tu.id ?? "",
        ...(tu.toolset_name === undefined ? {} : { toolset_name: tu.toolset_name }),
      };
      // The toolset's actions build on each other, so none is run after one
      // that failed. The older tool's model did not ask for that.
      if (toolset && failed) {
        toolResults.push({ ...of, content: [{ type: "text", text: NOT_EXECUTED }], is_error: true });
        history.push({ role: "tool", summary: `${action ?? "unknown"} → not executed` });
        continue;
      }
      try {
        toolResults.push({ ...of, content: await executeAction(screen, action, input) });
        history.push({ role: "tool", summary: `${action ?? "unknown"} → ok` });
      } catch (err) {
        failed = true;
        toolResults.push({
          ...of,
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          is_error: true,
        });
        history.push({ role: "tool", summary: `${action ?? "unknown"} → error` });
      }
    }

    messages.push({ role: "user", content: toolResults });
  }

  return {
    finalText: finalText || "(max iterations reached)",
    iterations: maxIter,
    costUsd: totalCost,
    history,
    reachedLimit: true,
  };
}

/**
 * Execute a single Computer Use action against a Playwright page.
 * Coordinates from Claude are in scaled space; we scale them back up.
 */
async function executeAction(screen: Screen, action: string | undefined, input: Record<string, unknown>): Promise<ResultContent> {
  const { page } = screen;
  const text = input.text as string | undefined;
  const onPage = (at: unknown): [number, number] | undefined =>
    Array.isArray(at) ? [Math.round(Number(at[0]) / screen.scale), Math.round(Number(at[1]) / screen.scale)] : undefined;
  const coord = onPage(input.coordinate);

  /** The place the call names, else where the cursor is; the cursor is there afterwards. */
  const place = (): [number, number] => {
    const at = coord ?? screen.cursor;
    if (!at) throw new Error(`${action} requires coordinate: the cursor has not been put anywhere yet`);
    screen.cursor = at;
    return at;
  };
  const screenshot = async (): Promise<ResultContent> => [
    await takeScaledScreenshot(page, screen.scaledWidth, screen.scaledHeight),
  ];
  const click = async (send: (x: number, y: number) => Promise<void>): Promise<ResultContent> => {
    const [x, y] = place();
    await withModifiers(page, text, () => send(x, y));
    return screenshot();
  };

  switch (action) {
    case "screenshot":
      return screenshot();
    case "left_click": {
      const [x, y] = place();
      await withModifiers(page, text, () => page.mouse.click(x, y));
      await page.waitForTimeout(300);
      return screenshot();
    }
    case "right_click":
      return click((x, y) => page.mouse.click(x, y, { button: "right" }));
    case "middle_click":
      return click((x, y) => page.mouse.click(x, y, { button: "middle" }));
    case "double_click":
      return click((x, y) => page.mouse.dblclick(x, y));
    case "triple_click":
      return click((x, y) => page.mouse.click(x, y, { clickCount: 3 }));
    case "left_click_drag": {
      // `coordinate` is where a drag that names its start ends.
      const start = onPage(input.start_coordinate) ?? coord;
      const end = onPage(input.end_coordinate) ?? (input.start_coordinate ? coord : undefined);
      if (!start || !end) {
        throw new Error("left_click_drag requires start and end coordinates");
      }
      await withModifiers(page, text, async () => {
        await page.mouse.move(start[0], start[1]);
        await page.mouse.down();
        await page.mouse.move(end[0], end[1], { steps: 10 });
        await page.mouse.up();
      });
      screen.cursor = end;
      return screenshot();
    }
    case "mouse_move": {
      if (!coord) throw new Error("mouse_move requires coordinate");
      const [x, y] = place();
      await page.mouse.move(x, y);
      return [{ type: "text", text: "moved" }];
    }
    case "cursor_position": {
      const [x, y] = place();
      return [{ type: "text", text: `X=${Math.round(x * screen.scale)}, Y=${Math.round(y * screen.scale)}` }];
    }
    case "type": {
      if (!text) throw new Error("type requires text");
      await page.keyboard.type(fillPlaceholders(text, screen.variables), { delay: 20 });
      return screenshot();
    }
    case "key": {
      if (!text) throw new Error("key requires text");
      const times = Math.min(Math.max(Math.trunc(Number(input.repeat ?? 1)) || 1, 1), MAX_KEY_REPEAT);
      for (let i = 0; i < times; i++) await page.keyboard.press(keysIn(text).join("+"));
      return screenshot();
    }
    case "hold_key": {
      if (!text) throw new Error("hold_key requires text");
      const duration = (input.duration as number) ?? 1;
      const keys = keysIn(text);
      for (const key of keys) await page.keyboard.down(key);
      await page.waitForTimeout(duration * 1000);
      for (const key of keys.reverse()) await page.keyboard.up(key);
      return [{ type: "text", text: "held" }];
    }
    case "scroll": {
      const direction = (input.scroll_direction as string) ?? "down";
      const amount = (input.scroll_amount as number) ?? 3;
      const dx = direction === "left" ? -amount * 100 : direction === "right" ? amount * 100 : 0;
      const dy = direction === "up" ? -amount * 100 : direction === "down" ? amount * 100 : 0;
      if (coord) {
        const [x, y] = place();
        await page.mouse.move(x, y);
      }
      await withModifiers(page, text, () => page.mouse.wheel(dx, dy));
      await page.waitForTimeout(300);
      return screenshot();
    }
    case "wait": {
      const duration = (input.duration as number) ?? 1;
      await page.waitForTimeout(duration * 1000);
      return [{ type: "text", text: `waited ${duration}s` }];
    }
    case "left_mouse_down":
    case "left_mouse_up": {
      if (coord) {
        const [x, y] = place();
        await page.mouse.move(x, y);
      }
      if (action === "left_mouse_down") await page.mouse.down();
      else await page.mouse.up();
      return [{ type: "text", text: action === "left_mouse_down" ? "mouse down" : "mouse up" }];
    }
    case "zoom":
      // Only the older tool can ask for this, and it is not told that it may.
      return screenshot();
    default:
      throw new Error(`Unsupported computer-use action: ${action}`);
  }
}

async function takeScaledScreenshot(
  page: Page,
  scaledWidth: number,
  scaledHeight: number,
): Promise<{
  type: "image";
  source: { type: "base64"; media_type: "image/png"; data: string };
}> {
  // Take native screenshot, then resize to the exact scaled dims we declared
  // in the tool definition. This ensures Claude's coordinate space matches
  // ours after we scale back up.
  const native = await page.screenshot({ type: "png", fullPage: false });

  // Use sharp if available; if not, fall back to sending the native buffer
  // (Claude will downsample on its side).
  try {
    const sharpMod = (await import("sharp").catch(() => null)) as
      | { default: (input: Buffer) => {
          resize: (w: number, h: number, opts: { fit: "fill" }) => {
            png: () => { toBuffer: () => Promise<Buffer> };
          };
        } }
      | null;
    if (sharpMod) {
      const resized = await sharpMod.default(native)
        .resize(scaledWidth, scaledHeight, { fit: "fill" })
        .png()
        .toBuffer();
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: resized.toString("base64"),
        },
      };
    }
  } catch {
    // fall through
  }

  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: native.toString("base64"),
    },
  };
}

/** `text` with each `%name%` placeholder replaced by its value. */
function fillPlaceholders(text: string, variables: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(variables)) out = out.split(`%${name}%`).join(value);
  return out;
}

/** Run `act` with the modifier keys named in `text` ("shift", "ctrl+shift") held down. */
async function withModifiers(page: Page, text: string | undefined, act: () => Promise<void>): Promise<void> {
  const held: string[] = [];
  try {
    for (const name of text?.split("+") ?? []) {
      const key = MODIFIERS[name.trim().toLowerCase()];
      if (!key) continue;
      await page.keyboard.down(key);
      held.unshift(key);
    }
    await act();
  } finally {
    for (const key of held) await page.keyboard.up(key);
  }
}

const MODIFIERS: Record<string, string> = {
  shift: "Shift",
  ctrl: "Control",
  control: "Control",
  alt: "Alt",
  super: "Meta",
  meta: "Meta",
  cmd: "Meta",
};

/** The names the model gives to keys (xdotool's), in lower case, where Playwright has another. */
const KEYS: Record<string, string> = {
  ...MODIFIERS,
  return: "Enter",
  enter: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  page_down: "PageDown",
  page_up: "PageUp",
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
};

/** The keys of a key or a combination ("ctrl+s"), under Playwright's names. */
function keysIn(text: string): string[] {
  return (text === "+" ? [text] : text.split("+")).map((name) => KEYS[name.trim().toLowerCase()] ?? name.trim());
}
