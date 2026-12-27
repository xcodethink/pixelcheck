/**
 * Which scenarios a run takes as which personas, and what to say when an id
 * does not exist or nothing is left to run.
 */
import { buildExecutionMatrix } from "./scenario.js";
import { closestName, nearestFirst } from "./schema-problems.js";
import type { Persona, Scenario } from "./types.js";

export interface RunSelection {
  scenarios: Map<string, Scenario>;
  personas: Map<string, Persona>;
  /** The ids asked for; none means all. */
  scenarioIds: string[];
  personaIds: string[];
  mode?: string;
  /** Where the scenarios were read, for the message that there are none. */
  scenariosDir: string;
  /** The command that was given, with this persona instead. */
  commandFor: (personaId: string) => string;
}

/** The units to run, with a warning for each id that does not exist. Throws when there is none, saying why and what to write instead. */
export function selectUnits(asked: RunSelection): {
  scenarios: Scenario[];
  matrix: ReturnType<typeof buildExecutionMatrix>;
  warnings: string[];
} {
  const { scenarios, personas, scenarioIds, personaIds, mode } = asked;
  const unknown = (kind: string, ids: string[], known: Map<string, unknown>): string[] =>
    ids.filter((id) => !known.has(id)).map((id) => `No ${kind} has the id "${id}".${nearest(id, known)}`);
  const unknownAsked = [...unknown("scenario", scenarioIds, scenarios), ...unknown("persona", personaIds, personas)];

  const chosen = [...scenarios.values()].filter(
    (s) => (scenarioIds.length === 0 || scenarioIds.includes(s.id)) && (!mode || (s.mode ?? "scripted") === mode),
  );
  const unknownNamed = chosen.flatMap((s) =>
    s.applies_to.personas.filter((id) => !personas.has(id)).map((id) => `The scenario "${s.id}" names a persona that does not exist: "${id}".${nearest(id, personas)}`),
  );
  const askedIds = personaIds.filter((id) => personas.has(id));
  const matrix = buildExecutionMatrix(chosen, new Set(personaIds.length > 0 ? askedIds : personas.keys()));
  if (matrix.length > 0) return { scenarios: chosen, matrix, warnings: [...unknownAsked, ...unknownNamed] };

  const why = [...unknownAsked];
  if (scenarios.size === 0) why.push(`There is no scenario file (.yaml) in ${asked.scenariosDir}.`);
  else if (chosen.length === 0 && why.length === 0) why.push(`No chosen scenario has \`mode: ${mode}\`.`);
  else if (chosen.length > 0 && askedIds.length > 0) {
    why.push(`No chosen scenario applies to the persona ${askedIds.map((id) => `"${id}"`).join(" or ")}:`);
    why.push(...chosen.slice(0, 5).map((s) => `  "${s.id}" applies to ${s.applies_to.personas.join(", ")}`));
    if (chosen.length > 5) why.push(`  and ${chosen.length - 5} more`);
    const works = chosen.flatMap((s) => s.applies_to.personas).find((id) => personas.has(id));
    if (works) why.push(`Run: ${asked.commandFor(works)}`);
    why.push(`${works ? "Or add" : "Add"} "- ${askedIds[0]}" to \`applies_to.personas\` in the file of a scenario.`);
  }
  // When the asked persona does not exist, what else the files name does not help.
  if (unknownAsked.length === 0) why.push(...unknownNamed);
  throw new Error(["Nothing to run.", ...why].join("\n"));
}

function nearest(id: string, known: Map<string, unknown>): string {
  const ids = [...known.keys()];
  const meant = closestName(id, ids);
  if (meant) return ` Did you mean "${meant}"?`;
  return ids.length > 0 ? ` Nearest ids: ${nearestFirst(id, ids).slice(0, 5).join(", ")}.` : "";
}
