import { z } from "zod";

// Names callers used in practice that share no word with the real parameter.
const ALIASES: Record<string, string[]> = {
  reply_query: ["note_query"], previous_assigned_to: ["expected_assigned_to"], expected_invariant: ["invariant"],
  refs: ["references"], contents: ["content"], list_id: ["root_list_id"], per_note_chars: ["max_chars_per_note"],
  query: ["name_fragment", "title_fragment"], name_contains: ["name_fragment"], title_fragment: ["query"],
  file: ["path"], summary: ["title"],
  verdict_rationale: ["rationale"], rationale: ["verdict_rationale"],
  reason: ["rationale", "resolution_reason", "override_reason"], note: ["text"], reporter: ["reporter_actor"],
  limit: ["top"], top: ["limit"],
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
    if (key === "max_bytes" && names.includes("max_chars")) return `${label} is unsupported. max_chars counts UTF-16 units and cannot enforce a byte limit.`;
    const perValue = names.find(name => name.startsWith("max_chars_per_"));
    if (key === "max_chars" && perValue) return `${label}: use ${perValue}. max_bytes limits the whole reply.`;
    if (key === "max_chars" && names.includes("max_bytes")) return `${label} is unsupported. Choose max_bytes in UTF-8 bytes for the serialized result_data.`;
    if ((key === "fields" || key === "sections") && names.includes("selections")) {
      return `${label} is unsupported. Pass one object per field, e.g. "selections":[{"field_path":["title"]}].`;
    }
    if (key === "bug_ids" && Object.hasOwn(shapeOf(shape.references) ?? {}, "bug_id")) {
      return `${label} is unsupported. Pass one object per bug, e.g. "references":[{"ledger_id":"L-...","bug_id":"B-..."}].`;
    }
    if (key === "resolution" && names.includes("status") && names.includes("commit_hash")) {
      return `${label} is unsupported. status accepts open, closed or all. For an exact resolution use list_bugs with one ledger_id and actionable_only=false.`;
    }
    if (key === "file" && names.includes("location")) return `${label} belongs in location.path. Include start_line or snippet.`;
    if ((key === "expected_behavior" || key === "actual_behavior") && names.includes("reproduction")) {
      return `${label} belongs in reproduction.${key === "expected_behavior" ? "expected" : "observed"}. Supply steps, observed and expected together.`;
    }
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
