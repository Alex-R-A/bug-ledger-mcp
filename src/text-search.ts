import type { Db } from "./db.js";

// Default lowercasing is context-sensitive for Greek final sigma. Folding both
// lowercase forms together makes literal substring matching independent of the
// characters that follow the query in a stored value.
export function folded(value: string): string {
  return value.toLowerCase().replace(/\u03c2/g, "\u03c3");
}

const wordCharacter = /[\p{L}\p{N}\p{M}\p{Pc}]/u;
function wordBefore(value: string, offset: number): boolean {
  if (offset === 0) return false;
  let start = offset - 1;
  const last = value.charCodeAt(start);
  if (last >= 0xdc00 && last <= 0xdfff && start > 0) {
    const first = value.charCodeAt(start - 1);
    if (first >= 0xd800 && first <= 0xdbff) start--;
  }
  return wordCharacter.test(value.slice(start, offset));
}
function wordAfter(value: string, offset: number): boolean {
  return offset < value.length && wordCharacter.test(String.fromCodePoint(value.codePointAt(offset)!));
}

export function wordBoundaries(text: string, start: number, end: number): boolean {
  return !wordBefore(text, start) && !wordAfter(text, end);
}

function foldedMatcher(query: string, wholeWord: boolean): (text: string) => boolean {
  const needle = folded(query);
  if (!wholeWord) return text => text.includes(needle);
  return text => {
    let from = 0;
    while (from <= text.length) {
      const at = text.indexOf(needle, from);
      if (at < 0) return false;
      if (wordBoundaries(text, at, at + needle.length)) return true;
      from = at + 1;
    }
    return false;
  };
}

/** Literal Unicode-lowercase matching; this is not full Unicode case folding. */
export function textMatcher(query: string, wholeWord = false): (value: string) => boolean {
  const matches = foldedMatcher(query, wholeWord);
  return value => matches(folded(value));
}

/** Tracks which of several queries occur in one record's texts, folding each text once. */
export function multiTextMatcher(queries: readonly string[], wholeWord = false) {
  const matchers = queries.map(query => foldedMatcher(query, wholeWord));
  return () => {
    const found = matchers.map(() => false);
    let missing = found.length;
    return {
      /** Returns true once every query has matched, so callers can stop reading. */
      add(value: string): boolean {
        const text = folded(value);
        for (let index = 0; index < matchers.length; index++) {
          if (!found[index] && matchers[index](text)) { found[index] = true; missing--; }
        }
        return missing === 0;
      },
      found,
    };
  };
}

// SQL-backed discovery needs the same literal matching without mutating data.
const registered = new WeakSet<Db>();
export function registerTextContains(db: Db): void {
  if (registered.has(db)) return;
  let lastQuery: string | undefined, match: ((value: string) => boolean) | undefined;
  db.function("ledger_text_contains", { deterministic: true }, (value: unknown, query: unknown) => {
    if (typeof value !== "string" || typeof query !== "string") return 0;
    if (query !== lastQuery) { lastQuery = query; match = textMatcher(query); }
    return match!(value) ? 1 : 0;
  });
  registered.add(db);
}
