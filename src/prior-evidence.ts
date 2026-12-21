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
  // A single normalized phrase can occupy more than a window in storage.
  const center = Math.max(left, Math.min(right - WINDOW, Math.floor((start + end - WINDOW) / 2)));
  const clipped = clipEnd(value, center);
  const offset = end - start > WINDOW || end - clipped > WINDOW ? start : clipped;
  return [offset, clipEnd(value, Math.min(right, offset + WINDOW))];
}

const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

// Translate hits back to the stored UTF-16 text. Case expansion and composition
// can cancel out in total length while shifting the hit inside the string.
function originalOffsets(value: string, text: string, composed: boolean) {
  if (!composed && text.length === value.length) return undefined;
  const starts = new Uint32Array(text.length + 1), ends = new Uint32Array(text.length + 1);
  let position = 0, original = 0;
  function mapSpan(length: number, width: number) {
    starts.fill(original, position, position + width);
    original += length;
    ends.fill(original, position + 1, position + width + 1);
    position += width;
  }
  function asciiUntil(stop: number) {
    while (original < stop) {
      starts[position++] = original++;
      ends[position] = original;
    }
  }
  // Only an ASCII run's last character can combine with a following mark.
  for (const match of value.matchAll(/\p{ASCII}?\P{ASCII}+/gu)) {
    const chunk = match[0];
    asciiUntil(match.index);
    if (composed && chunk.toLowerCase().normalize("NFC").length === 1) {
      mapSpan(chunk.length, 1);
    } else if (composed) {
      for (const { segment } of graphemes.segment(chunk)) {
        mapSpan(segment.length, segment.toLowerCase().normalize("NFC").length);
      }
    } else {
      for (const point of chunk) mapSpan(point.length, point.toLowerCase().length);
    }
  }
  asciiUntil(value.length);
  starts[position] = value.length;
  return { starts, ends };
}

export function compileQuestions(input: Question[], wholeWord: boolean) {
  const terms: string[] = [], needles: string[] = [], canonical: string[] = [], memberships: number[][] = [];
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
      const needle = folded(term), normalized = needle.normalize("NFC");
      let id = canonical.indexOf(normalized);
      if (id < 0) {
        id = terms.length;
        terms.push(term); needles.push(needle); canonical.push(normalized); memberships.push([]);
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

  const changed = needles.some((term, i) => term !== canonical[i]);
  function scanText(value: string, text: string, queries: string[], found: Set<number>, composed: boolean, best?: Passage) {
    let original: ReturnType<typeof originalOffsets>;
    let left = 0;
    // One live occurrence per term. Move past the leftmost start to find
    // later clusters, even when the first occurrence was in an unrelated line.
    function paragraph(right: number) {
      const part = text.slice(left, right);
      const occurrences: Occurrence[] = [];
      function advance(id: number, from: number): Occurrence | undefined {
        const needle = queries[id];
        for (let i = part.indexOf(needle, from - left); i >= 0; i = part.indexOf(needle, i + 1)) {
          const at = i + left;
          if (!wholeWord || wordBoundaries(text, at, at + needle.length)) return { term: id, start: at, end: at + needle.length };
        }
      }
      for (let id = 0; id < queries.length; id++) {
        const item = advance(id, left);
        if (item) { occurrences.push(item); found.add(id); }
      }
      if (!occurrences.length) return;
      original ??= originalOffsets(value, text, composed);
      const begin = (i: number) => original ? original.starts[i] : i;
      const finish = (i: number) => original ? original.ends[i] : i;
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
  function scan(value: string, found: Set<number>): Passage | undefined {
    if (!value || !terms.length) return;
    const raw = folded(value);
    const literal = scanText(value, raw, needles, found, false);
    if (literal?.terms.length === terms.length) return literal;
    const normalized = raw.normalize("NFC");
    if (!changed && normalized === raw) return literal;
    return scanText(value, normalized, canonical, found, normalized !== raw, literal);
  }
  return { terms, questions, votes, scan };
}
