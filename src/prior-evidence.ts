import { folded, wordBoundaries } from "./text-search.js";
import { LedgerError, assertWellFormedText } from "./util.js";
import { MAX_SEARCH_QUERIES } from "./ops.js";

export const WINDOW = 275;
export type Question = string | { label?: string; alternatives: string[] };
export type Passage = { offset: number; end: number; terms: number[]; votes: number };
type Occurrence = { term: number; start: number; end: number };

export function clipEnd(value: string, end: number): number {
  return end > 0 && end < value.length && /[\ud800-\udbff]/.test(value[end - 1]) && /[\udc00-\udfff]/.test(value[end]) ? end - 1 : end;
}

export function excerptBounds(value: string, start: number, end: number, left = 0, right = value.length): [number, number] {
  const offset = Math.max(left, Math.min(right - WINDOW, Math.floor((start + end - WINDOW) / 2)));
  return [clipEnd(value, offset), Math.max(end, clipEnd(value, Math.min(right, offset + WINDOW)))];
}

// Only allocate a translation table when lowercasing actually expands the text.
// A partial match inside an expansion still points at the entire original character.
function originalOffsets(value: string, text: string) {
  if (text.length === value.length) return undefined;
  const offsets = new Uint32Array(text.length + 1);
  let position = 0, original = 0;
  for (const point of value) {
    const width = point.toLowerCase().length;
    offsets.fill(original, position, position + width);
    position += width;
    original += point.length;
  }
  offsets[position] = original;
  return offsets;
}

export function compileQuestions(input: Question[], wholeWord: boolean) {
  const terms: string[] = [], needles: string[] = [], memberships: number[][] = [];
  let count = 0;
  const questions = input.map((q, index) => {
    const alternatives = typeof q === "string" ? [q] : q.alternatives;
    if (!alternatives.length || (count += alternatives.length) > MAX_SEARCH_QUERIES) {
      throw new LedgerError("Use nonempty questions with at most 50 alternatives in total.", { code: "INVALID_FILTER", field: "questions" });
    }
    const ids = new Set<number>();
    for (const term of alternatives) {
      assertWellFormedText(term, "questions");
      if (!term.trim() || term.length > WINDOW || /\r?\n[ \t]*\r?\n/.test(term)) {
        throw new LedgerError("Supply single-paragraph literal phrases of 1 to 275 characters. Split a long draft into questions.", { code: "INVALID_FILTER", field: "questions" });
      }
      const needle = folded(term);
      let id = needles.indexOf(needle);
      if (id < 0) {
        id = terms.length;
        terms.push(term); needles.push(needle); memberships.push([]);
      }
      if (!ids.has(id)) memberships[id].push(index);
      ids.add(id);
    }
    return { ...(typeof q !== "string" && q.label !== undefined ? { label: q.label } : {}), terms: [...ids] };
  });

  // One shared literal can satisfy two coverage counters but earns only one
  // ranking vote. Match distinct literals to distinct questions, even if the
  // first literal has more than one possible assignment.
  const shared = memberships.some(q => q.length > 1);
  function votes(ids: number[]) {
    if (!shared) return new Set(ids.map(i => memberships[i][0])).size;
    const assigned = new Map<number, number>();
    function place(id: number, seen: Set<number>): boolean {
      for (const q of memberships[id]) {
        if (seen.has(q)) continue;
        seen.add(q);
        const other = assigned.get(q);
        if (other === undefined || place(other, seen)) { assigned.set(q, id); return true; }
      }
      return false;
    }
    for (const id of ids) place(id, new Set());
    return assigned.size;
  }

  function scan(value: string, found: Set<number>): Passage | undefined {
    if (!value || !terms.length) return;
    const text = folded(value), original = originalOffsets(value, text);
    let best: Passage | undefined;
    let left = 0;
    // One live occurrence per term. Move past the leftmost start to find
    // later clusters, even when the first occurrence was in an unrelated line.
    function paragraph(right: number) {
      const part = text.slice(left, right);
      const occurrences: Occurrence[] = [];
      function advance(id: number, from: number): Occurrence | undefined {
        const needle = needles[id];
        for (let i = part.indexOf(needle, from - left); i >= 0; i = part.indexOf(needle, i + 1)) {
          const at = i + left;
          if (!wholeWord || wordBoundaries(text, at, at + needle.length)) return { term: id, start: at, end: at + needle.length };
        }
      }
      for (let id = 0; id < needles.length; id++) {
        const item = advance(id, left);
        if (item) { occurrences.push(item); found.add(id); }
      }
      const begin = (i: number) => original ? original[i] : i;
      const finish = (i: number) => {
        if (!original || i === 0) return i;
        const last = original[i - 1];
        return last + (value.codePointAt(last)! > 0xffff ? 2 : 1);
      };
      while (occurrences.length) {
        const start = Math.min(...occurrences.map(o => o.start));
        const close = occurrences.filter(o => o.start === start || finish(o.end) <= begin(start) + WINDOW);
        const ids = close.map(o => o.term), score = votes(ids);
        if (!best || score > best.votes || (score === best.votes && ids.length > best.terms.length)) {
          const end = Math.max(...close.map(o => o.end));
          const [offset, stop] = excerptBounds(value, begin(start), finish(end), begin(left), finish(right));
          best = { offset, end: stop, terms: ids, votes: score };
        }
        if (close.length === occurrences.length) break;
        for (let i = occurrences.length - 1; i >= 0; i--) {
          if (occurrences[i].start !== start) continue;
          const next = advance(occurrences[i].term, start + 1);
          if (next) occurrences[i] = next;
          else occurrences.splice(i, 1);
        }
      }
    }
    for (const match of text.matchAll(/\r?\n[ \t]*\r?\n/g)) {
      paragraph(match.index);
      left = match.index + match[0].length;
    }
    paragraph(text.length);
    return best;
  }
  return { terms, questions, votes, scan };
}
