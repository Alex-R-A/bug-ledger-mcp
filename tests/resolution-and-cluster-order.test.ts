import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, closeBug, createLedger, editBug, findDuplicateCandidates } from "../src/ops.js";
import { correctBug, resolveBug, verifyBug } from "../src/workflow.js";

let work: string, project: string, db: Db, ledgerId: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-resolution-cluster-")); project = join(work, "project");
  // The real path keeps stored locations inside the ledger root on every
  // platform; macOS reaches tmpdir() through a /var symlink.
  mkdirSync(project); project = realpathSync(project); writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  db = openDb(join(work, "ledger.db"));
  ledgerId = createLedger(db, { project_key: "regression", repo_path: project, name: "temporary fixture" }).ledger_id;
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

function bug(title = "identical defect title") {
  return addBug(db, {
    ledger_id: ledgerId, title, location: { path: "app.ts", start_line: 1 },
    code_path: "fixture", invariant: "zero", failure: "one", evidence: "fixture",
    reproduction: { steps: ["Read fixture."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Change fixture.", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture",
  }).bug_id;
}
function state() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() }));
}
function force(bug_id: string, resolution: string) {
  return { ledger_id: ledgerId, bug_id, actor_id: "reviewer", force: true, reason: "administrative override", resolution };
}

describe("direct resolution reason invariant", () => {
  it.each([null, "", " \t"])("rejects wont_fix with stored reason %j and rolls back earlier verdict edits", reason => {
    const id = bug();
    db.prepare("UPDATE bugs SET resolution_reason=? WHERE ledger_id=?").run(reason, ledgerId);
    const before = state();
    expect(() => editBug(db, {
      ...force(id, "wont_fix"), verdict: "confirmed", verdict_rationale: "reviewed source", counter_evidence: "none found",
    })).toThrow("wont_fix requires resolution_reason.");
    expect(state()).toEqual(before);
  });

  it("retains a nonblank reason for a forced transition and a subsequent no-op", () => {
    const id = bug();
    closeBug(db, { ledger_id: ledgerId, bug_id: id, actor_id: "fixture", resolution: "already_fixed", resolution_reason: "recorded product decision" });
    expect(editBug(db, force(id, "wont_fix"))).toMatchObject({ changed: ["resolution"] });
    expect(db.prepare("SELECT resolution,resolution_reason,revision FROM bugs WHERE ledger_id=?").get(ledgerId))
      .toEqual({ resolution: "wont_fix", resolution_reason: "recorded product decision", revision: 1 });
    const before = state();
    expect(editBug(db, force(id, "wont_fix"))).toMatchObject({ changed: [], note: "no fields changed" });
    expect(state()).toEqual(before);
  });

  it("keeps ordinary fixed edits and reopen metadata clearing intact", () => {
    const id = bug();
    expect(editBug(db, force(id, "fixed"))).toMatchObject({ changed: ["resolution"] });
    closeBug(db, { ...force(id, "wont_fix"), resolution_reason: "recorded decision" });
    expect(editBug(db, force(id, "open"))).toMatchObject({ changed: ["resolution", "resolution_reason"] });
    expect(db.prepare("SELECT resolution,resolution_reason,resolver_actor,resolved_at,commit_hash FROM bugs WHERE ledger_id=?").get(ledgerId))
      .toEqual({ resolution: "open", resolution_reason: null, resolver_actor: null, resolved_at: null, commit_hash: null });
    const before = state();
    expect(() => editBug(db, force(id, "wont_fix"))).toThrow("wont_fix requires resolution_reason.");
    expect(state()).toEqual(before);
  });

  it("preserves protected public intent resolution and correction paths", () => {
    const id = bug();
    const verified = verifyBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: 1, actor_id: "reviewer", verdict: "confirmed", rationale: "reviewed source", counter_evidence: "none found" });
    const before = state();
    expect(() => resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: verified.revision, actor_id: "reviewer", resolution: "wont_fix", resolution_reason: "" }))
      .toThrow("wont_fix requires resolution_reason.");
    expect(() => correctBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: verified.revision, actor_id: "reviewer", override_reason: "administrative override", changes: { resolution: "wont_fix" } }))
      .toThrow("wont_fix requires resolution_reason.");
    expect(state()).toEqual(before);
    const resolved = resolveBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: verified.revision, actor_id: "reviewer", resolution: "wont_fix", resolution_reason: "product decision" });
    expect(resolved.resolution).toBe("wont_fix");
    const corrected = correctBug(db, { ledger_id: ledgerId, bug_id: id, expected_revision: resolved.revision, actor_id: "reviewer", override_reason: "reopened after review", changes: { resolution: "open" } });
    expect(corrected.changed).toContain("resolution");
    expect(db.prepare("SELECT resolution,resolution_reason FROM bugs WHERE ledger_id=?").get(ledgerId)).toEqual({ resolution: "open", resolution_reason: null });
  });
});

function storedCluster(path: string, count = 2, start = 1, title = "identical defect title") {
  // Control stored path spellings without depending on filesystem normalization.
  for (let index = 0; index < count; index++) {
    const id = bug(title), seq = Number(id.slice(2));
    db.prepare("UPDATE bug_locations SET path=?,start_line=?,end_line=? WHERE ledger_id=? AND bug_seq=?")
      .run(path, start, start + 1, ledgerId, seq);
  }
}
describe("duplicate cluster total ordering", () => {
  it("keeps locale-equal distinct paths stable across unordered SQLite traversal and top truncation", () => {
    const composed = join(project, "\u00e9.ts"), decomposed = join(project, "e\u0301.ts");
    expect(composed).not.toBe(decomposed); expect(composed.localeCompare(decomposed)).toBe(0);
    storedCluster(composed); storedCluster(decomposed);
    const files = ["\u00e9.ts", "e\u0301.ts"].sort();
    db.pragma("reverse_unordered_selects = OFF");
    const forward = findDuplicateCandidates(db, { ledger_id: ledgerId, actionable_only: false });
    expect(forward.clusters.map(cluster => cluster.file)).toEqual(files);
    expect(findDuplicateCandidates(db, { ledger_id: ledgerId, actionable_only: false, top: 1 }).clusters[0].file).toBe(files[0]);
    db.pragma("reverse_unordered_selects = ON");
    expect(findDuplicateCandidates(db, { ledger_id: ledgerId, actionable_only: false })).toEqual(forward);
    expect(findDuplicateCandidates(db, { ledger_id: ledgerId, actionable_only: false, top: 1 }).clusters[0].file).toBe(files[0]);
    expect(findDuplicateCandidates(db, { ledger_id: ledgerId, actionable_only: false })).toEqual(forward);
  });

  it("keeps cluster size, title similarity and same-file line ordering ahead of the final tie", () => {
    const crowded = join(project, "z.ts"), alike = join(project, "b.ts"), distinct = join(project, "a.ts");
    storedCluster(crowded, 3);
    storedCluster(alike, 2, 10); storedCluster(alike, 2, 1);
    storedCluster(distinct, 1, 1, "alpha"); storedCluster(distinct, 1, 1, "omega");
    const clusters = findDuplicateCandidates(db, { ledger_id: ledgerId }).clusters;
    expect(clusters.map(cluster => [cluster.file, cluster.line_span.start])).toEqual([
      ["z.ts", 1], ["b.ts", 1], ["b.ts", 10], ["a.ts", 1],
    ]);
    expect(clusters.map(cluster => cluster.members_total)).toEqual([3, 2, 2, 2]);
    expect(clusters.map(cluster => cluster.title_similarity)).toEqual([1, 1, 1, 0]);
  });
});
