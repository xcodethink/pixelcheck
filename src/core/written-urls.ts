/**
 * The addresses a user wrote for one unit of a run: the config's `base_url`
 * and `admin_url`, the scenario's `start_url`, and the URL of each step,
 * with the unit's own values filled in. The network guard opens them
 * (net-guard/run-guard.ts).
 */
import { substituteTemplate } from "./scenario.js";
import type { Persona, ProjectConfig, Scenario } from "./types.js";

export function writtenUrls(
  config: Pick<ProjectConfig, "base_url" | "admin_url">,
  scenario: Pick<Scenario, "start_url" | "steps">,
  persona: Persona,
  stripeSecrets?: Record<string, string>,
): string[] {
  const values = {
    persona: persona as unknown as Record<string, unknown>,
    env: process.env as Record<string, string>,
    stripe: stripeSecrets,
  };
  const steps = (scenario.steps ?? []).flatMap((step) => (step.type === "visit" ? [step.url] : []));
  return [config.base_url, config.admin_url, scenario.start_url, ...steps].flatMap((url) => {
    if (url === undefined) return [];
    let filled: string;
    try {
      filled = substituteTemplate(url, values);
    } catch {
      // It names a variable scenarios may not read; the step fails and says so.
      return [];
    }
    return hostIsOpen(filled) ? [] : [filled];
  });
}

/**
 * Whether a URL's host is still a template. A `${store.x}` holds what a page
 * or an email gave earlier in the run: it may fill in a path, but it does
 * not say what the user wrote when it chooses the host.
 */
export function hostIsOpen(url: string): boolean {
  // Read without parsing: a template is not a valid host.
  const host = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1] ?? url;
  return host.includes("${");
}
