/**
 * Listeners that can all be taken off again.
 *
 * A page whose browser is closed with the call takes its listeners along. In
 * a browser that stays open between calls, each call's listeners would stay
 * on the page, and every later call would add its own.
 */

type Listener = (...args: never[]) => unknown;

/** `target.on`, and a function that takes off whatever was added through it. A target without `off` keeps them. */
export function removableListeners<T extends { on: unknown }>(target: T): { on: T["on"]; removeAll: () => void } {
  const emitter = target as unknown as Record<"on" | "off", ((event: string, listener: Listener) => unknown) | undefined>;
  const added: Array<[string, Listener]> = [];
  const on = (event: string, listener: Listener): unknown => {
    added.push([event, listener]);
    return emitter.on!(event, listener);
  };
  return {
    on: on as T["on"],
    removeAll: () => {
      for (const [event, listener] of added.splice(0)) emitter.off?.(event, listener);
    },
  };
}
