import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { createLedger, SAME_FILE_HINT_CAP } from "../src/ops.js";
import { reportBug } from "../src/workflow.js";

let work: string, db: Db, ledger: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-nearest-hints-"))); mkdirSync(join(work, "src"));
  for (const file of ["src/hot.ts", "src/other.ts"]) writeFileSync(join(work, file), Array.from({ length: 3000 }, (_, index) => `line ${index}`).join("\n"));
  db = openDb(join(work, "l.db")); ledger = createLedger(db, { project_key: "p", repo_path: work, name: "one" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

type Range = readonly [start: number, end: number];
interface Place { path?: string; range: Range; metadata_only?: true }
const anchor = ({ path = "src/hot.ts", range, metadata_only }: Place) =>
  metadata_only ? { path, start_line: range[0], metadata_only } : { path, start_line: range[0], end_line: range[1] };
// reportBug types the list loosely; these are the fields report_bug's output schema declares.
type Filed = { bug_id: string; existing_bugs_on_same_file: { bug_id: string; title: string }[]; existing_bugs_on_same_file_total: number };
function file(primary: Place, additional: Place[] = [], request_id?: string): Filed {
  return reportBug(db, { ledger_id: ledger, ...(request_id ? { request_id } : {}), title: `report at ${primary.range.join("-")}`, location: anchor(primary),
    ...(additional.length ? { additional_locations: additional.map(anchor) } : {}), code_path: "c", invariant: "i", failure: "f",
    reproduction: { steps: ["s"], observed: "o", expected: "e" }, evidence: "e", smallest_safe_fix: "x", severity: "low", confidence: "high",
    categories: ["logic_bug"], actor_id: "finder", model: "synthetic/n/1" }) as Filed;
}
const listed = (result: Filed) => result.existing_bugs_on_same_file.map(hint => hint.bug_id);

// The expected order is worked out here from the ranges, never read from Ledger:
// lines between two ranges (0 when they share a line), nearest first, then filing order.
const gap = (a: Range, b: Range) => Math.max(b[0] - a[1], a[0] - b[1], 0);
function nearestFirst(target: Range, earlier: { id: string; onHotFile: Range[] }[]) {
  return earlier.map((report, filed) => ({ id: report.id, filed, distance: Math.min(...report.onHotFile.map(range => gap(target, range))) }))
    .sort((a, b) => a.distance - b.distance || a.filed - b.filed).slice(0, SAME_FILE_HINT_CAP).map(report => report.id);
}

describe("report_bug same-file hints", () => {
  it("shows the report on the same lines when more than ten older reports sit elsewhere in the file", () => {
    const far = Array.from({ length: SAME_FILE_HINT_CAP + 2 }, (_, index) => file({ range: [100 + 50 * index, 105 + 50 * index] }).bug_id);
    const sameLines = file({ range: [2000, 2010] }).bug_id;
    const result = file({ range: [2005, 2006] });
    expect(result.existing_bugs_on_same_file_total).toBe(SAME_FILE_HINT_CAP + 3);
    expect(listed(result)).toHaveLength(SAME_FILE_HINT_CAP);
    expect(listed(result)[0]).toBe(sameLines);
    // The rest are the nearest of the others: here the ones filed last.
    expect(listed(result).slice(1)).toEqual(far.slice(3).reverse());
  });

  it("orders by distance above or below the new lines, then oldest first", () => {
    const target: Range = [1000, 1010];
    const ranges: Range[] = [[2900, 2950], [1011, 1015], [1, 2], [1010, 1020], [900, 950], [990, 999], [1100, 1200], [1005, 1006]];
    const earlier = ranges.map(range => ({ id: file({ range }).bug_id, onHotFile: [range] }));
    // One line number only: a metadata-only report covers start_line alone.
    earlier.push({ id: file({ range: [1012, 1012], metadata_only: true }).bug_id, onHotFile: [[1012, 1012]] });
    const result = file({ range: target });
    expect(listed(result)).toEqual(nearestFirst(target, earlier));
    // Spelled out once, so the helper above is not the only witness: 1010-1020 and 1005-1006 share a line with the target.
    expect(listed(result).slice(0, 4)).toEqual([earlier[3].id, earlier[7].id, earlier[1].id, earlier[5].id]);
    expect(result.existing_bugs_on_same_file_total).toBe(9);
  });

  it("measures a report by its nearest location on this file, ignores its other files, and counts it once", () => {
    const target: Range = [1000, 1010];
    const twoHere = file({ range: [1, 2] }, [{ range: [1003, 1004] }]).bug_id;
    const otherFileNear = file({ path: "src/other.ts", range: [1000, 1010] }, [{ range: [500, 501] }]).bug_id;
    const close = file({ range: [1020, 1021] }).bug_id;
    file({ path: "src/other.ts", range: [1000, 1010] });
    const result = file({ range: target });
    expect(listed(result)).toEqual([twoHere, close, otherFileNear]);
    expect(result.existing_bugs_on_same_file_total).toBe(3);
  });

  it("keeps the cap, the total and oldest-first among equally near reports", () => {
    const far = Array.from({ length: 5 }, (_, index) => file({ range: [10 + index, 10 + index] }).bug_id);
    const same = Array.from({ length: SAME_FILE_HINT_CAP + 2 }, () => file({ range: [700, 710] }).bug_id);
    const result = file({ range: [705, 706] });
    expect(listed(result)).toEqual(same.slice(0, SAME_FILE_HINT_CAP));
    expect(result.existing_bugs_on_same_file_total).toBe(far.length + same.length);
    // From far away every earlier report still appears in one fixed order.
    expect(listed(file({ range: [2990, 2991] }))).toEqual(same.slice(0, SAME_FILE_HINT_CAP));
  });

  it("returns the same stored list when the same request is repeated", () => {
    for (const range of [[100, 101], [900, 901], [40, 41]] as Range[]) file({ range });
    const first = file({ range: [899, 902] }, [], "retry-1"), again = file({ range: [899, 902] }, [], "retry-1");
    expect(again).toEqual(first);
    expect(first.existing_bugs_on_same_file.map(hint => hint.title)).toEqual(["report at 900-901", "report at 100-101", "report at 40-41"]);
  });
});
