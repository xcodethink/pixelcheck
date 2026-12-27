/** `value` as a number of tokens, or null when it is not one: a gateway's reply can hold anything. */
export function asTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
