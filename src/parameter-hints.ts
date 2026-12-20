import { z } from "zod";

// Names callers used in practice that share no word with the real parameter.
const ALIASES: Record<string, string[]> = {
  reply_query: ["note_query"], previous_assigned_to: ["expected_assigned_to"], expected_invariant: ["invariant"],
  refs: ["references"], fields: ["selections"], sections: ["selections"], contents: ["content"],
  query: ["name_fragment", "title_fragment"], name_contains: ["name_fragment"], title_fragment: ["query"],
  max_bytes: ["max_chars"], max_chars: ["max_bytes"], resolution: ["status"], file: ["path", "location"],
  summary: ["title"], expected_behavior: ["reproduction"], actual_behavior: ["reproduction"],
};

type Shape = Record<string, unknown>;

/** The fields of an object schema, looking through optional, nullable and array wrappers. */
function shapeOf(schema: unknown): Shape | undefined {
  let current = schema as { _zod?: { def?: { type?: string; shape?: Shape; innerType?: unknown; element?: unknown } } } | undefined;
  for (let depth = 0; depth < 6 && current?._zod?.def; depth++) {
    const { def } = current._zod;
    if (def.type === "object") return def.shape;
    current = (def.innerType ?? def.element) as typeof current;
  }
  return undefined;
}

const words = (name: string): string[] => name.toLowerCase().split("_").map(word => word.replace(/s$/, ""));

function closest(unknown: string, names: readonly string[]): string | undefined {
  const alias = Object.hasOwn(ALIASES, unknown) && ALIASES[unknown].find(name => names.includes(name));
  if (alias) return alias;
  // Dropping arbitrary prefixes can turn a precondition into a write.
  const wanted = words(unknown.replace(/^the_/, "")).join("_");
  return names.find(name => words(name).join("_") === wanted);
}

/** Explains rejected parameter names by naming the accepted ones. */
export function unknownParameterMessage(keys: readonly string[], shape: Shape | undefined): string | undefined {
  if (shape === undefined) return undefined;
  const names = Object.keys(shape);
  const hints = keys.slice(0, 5).map(key => {
    const label = JSON.stringify(key.slice(0, 64));
    const parent = names.find(name => Object.hasOwn(shapeOf(shape[name]) ?? {}, key));
    const match = closest(key, names);
    if (match !== undefined) return `${label}: use ${match}.`;
    return parent === undefined ? `${label} is not accepted.` : `${label} belongs inside ${parent}.`;
  });
  return `Unknown parameter${keys.length === 1 ? "" : "s"}. ${hints.join(" ")} Accepted here: ${names.join(", ")}.`;
}

/** Applies to every strict tool schema in this process; other messages keep their defaults. */
export function installParameterHints(): void {
  z.config({
    customError: issue => issue.code === "unrecognized_keys"
      ? unknownParameterMessage(issue.keys as string[], shapeOf(issue.inst)) : undefined,
  });
}
