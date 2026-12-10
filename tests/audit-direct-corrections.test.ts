import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, appendBugNote, closeBug, createLedger, createList, editBug, findSimilarBugs } from "../src/ops.js";
import { correctBug, reopenBug, resolveBug, verifyBug } from "../src/workflow.js";
import { setItemTags } from "../src/extended-ops.js";
import { canonicalTags } from "../src/util.js";

type Changes = Parameters<typeof correctBug>[1]["changes"];

let db: Db, work: string, project: string, ledgerId: string, bugId: string;
const original = {
  title: "original finding",
  code_path: "read input and return one",
  invariant: "the result must be zero",
  failure: "the result is one",
  evidence: "the fixture returns one",
  reproduction: { steps: ["Read the fixture."], observed: "one", expected: "zero" },
  smallest_safe_fix: "Return zero.",
  severity: "low", confidence: "high", categories: ["logic_bug", "maintainability"],
  tags: ["original_tag"], actor_id: "finder", verdict: "confirmed",
  verdict_rationale: "The return value differs from the invariant.",
  counter_evidence: "The fixture does not contain an alternate zero-return path.",
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-audit-direct-"));
  project = join(work, "project"); mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "export const value = 1;\n");
  db = openDb(join(work, "ledger.db"));
  ledgerId = createLedger(db, { project_key: "direct-corrections", repo_path: project, name: "fixture" }).ledger_id;
  bugId = addBug(db, { ...original, ledger_id: ledgerId, location: { path: "app.ts", start_line: 1 } }).bug_id;
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function correct(changes: Changes, expectedRevision = 1) {
  return correctBug(db, {
    ledger_id: ledgerId, bug_id: bugId, expected_revision: expectedRevision,
    actor_id: "administrator", override_reason: "Correct the recorded finding.", changes,
  });
}

function storedState() {
  return ["ledgers", "bugs", "bug_locations", "bug_notes", "edit_log", "bug_events", "sqlite_sequence"]
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]);
}

function combinedPatch(): Changes {
  return {
    title: "this change must roll back on invalid structured content",
    tags: ["changed_tag"], resolution: "already_fixed", commit_hash: "verified-fix",
    resolution_reason: "The finding was already repaired.", code_path: "valid revised path",
  };
}

describe("direct correction required fields", () => {
  const invalidProse: [string, unknown][] = [];
  for (const field of ["code_path", "invariant", "failure", "smallest_safe_fix"]) {
    for (const value of ["", " \n\t ", null, 17]) invalidProse.push([field, value]);
  }

  it.each(invalidProse)("rejects %s=%j and rolls back all correction families", (field, value) => {
    const before = storedState();
    const changes = { ...combinedPatch(), [field]: value } as unknown as Changes;
    expect(() => correct(changes)).toThrowError(expect.objectContaining({
      code: "INVALID_FIELD", field: `changes.${field}`,
    }));
    expect(storedState()).toEqual(before);
    expect(db.inTransaction).toBe(false);
  });

  const validReproduction = { steps: ["Read the revised fixture."], observed: "two", expected: "zero" };
  const sparseSteps: string[] = [];
  sparseSteps.length = 1;
  const invalidReproductions: [string, unknown][] = [
    ["null", null],
    ["missing members", {}],
    ["string shape", "Read the fixture."],
    ["null steps", { ...validReproduction, steps: null }],
    ["empty steps", { ...validReproduction, steps: [] }],
    ["blank step", { ...validReproduction, steps: [""] }],
    ["whitespace step", { ...validReproduction, steps: [" \n\t "] }],
    ["numeric step", { ...validReproduction, steps: [12] }],
    ["sparse steps", { ...validReproduction, steps: sparseSteps }],
    ["blank observed", { ...validReproduction, observed: "" }],
    ["whitespace observed", { ...validReproduction, observed: " \t " }],
    ["missing observed", { ...validReproduction, observed: undefined }],
    ["null observed", { ...validReproduction, observed: null }],
    ["numeric observed", { ...validReproduction, observed: 12 }],
    ["blank expected", { ...validReproduction, expected: "" }],
    ["whitespace expected", { ...validReproduction, expected: " \n " }],
    ["missing expected", { ...validReproduction, expected: undefined }],
    ["null expected", { ...validReproduction, expected: null }],
    ["boolean expected", { ...validReproduction, expected: false }],
  ];

  it.each(invalidReproductions)("rejects reproduction with %s without retaining prior writes", (_label, reproduction) => {
    const before = storedState();
    const changes = { ...combinedPatch(), reproduction } as unknown as Changes;
    expect(() => correct(changes)).toThrowError(expect.objectContaining({
      code: "INVALID_REPRODUCTION", field: "changes.reproduction",
    }));
    expect(storedState()).toEqual(before);
    expect(db.inTransaction).toBe(false);
  });

  it("commits a valid mixed correction with one revision and the actual audit changes", () => {
    const changes: Changes = {
      title: "revised finding", tags: ["revised_tag"], resolution: "already_fixed",
      commit_hash: "verified-fix", resolution_reason: "The finding was repaired before this audit.",
      code_path: "read the revised input", invariant: "zero remains unchanged", failure: "two was returned",
      reproduction: validReproduction, smallest_safe_fix: "Return the input unchanged.",
    };
    const result = correct(changes);
    const expectedFields = [
      "title", "tags", "resolution", "commit_hash", "resolution_reason", "code_path", "invariant", "failure",
      "reproduction", "smallest_safe_fix",
    ];
    expect(result).toMatchObject({ bug_id: bugId, revision: 2 });
    expect([...result.changed].sort()).toEqual([...expectedFields].sort());
    expect(db.prepare("SELECT title,code_path,invariant,failure,reproduction,smallest_safe_fix,resolution,commit_hash,resolution_reason,revision,resolver_actor FROM bugs WHERE ledger_id=? AND seq=1").get(ledgerId))
      .toEqual({
        title: changes.title, code_path: changes.code_path, invariant: changes.invariant, failure: changes.failure,
        reproduction: JSON.stringify(validReproduction), smallest_safe_fix: changes.smallest_safe_fix,
        resolution: "already_fixed", commit_hash: "verified-fix", resolution_reason: changes.resolution_reason,
        revision: 2, resolver_actor: "administrator",
      });
    const edits = db.prepare("SELECT field,actor,forced,reason FROM edit_log WHERE ledger_id=? ORDER BY rowid").all(ledgerId) as {
      field: string; actor: string; forced: number; reason: string;
    }[];
    expect(edits.map(edit => edit.field).sort()).toEqual([...expectedFields].sort());
    for (const edit of edits) expect(edit).toMatchObject({ actor: "administrator", forced: 1, reason: "Correct the recorded finding." });
    expect(db.prepare("SELECT event_type,actor_id,old_resolution,new_resolution FROM bug_events WHERE ledger_id=? ORDER BY id").all(ledgerId))
      .toEqual([
        { event_type: "filed", actor_id: "finder", old_resolution: null, new_resolution: "open" },
        { event_type: "resolved", actor_id: "administrator", old_resolution: "open", new_resolution: "already_fixed" },
      ]);
  });

  it("keeps semantic set and identical structured no-ops free of revision and history changes", () => {
    const before = storedState();
    const result = correct({
      title: original.title, code_path: original.code_path, invariant: original.invariant,
      failure: original.failure, reproduction: original.reproduction, smallest_safe_fix: original.smallest_safe_fix,
      tags: ["ORIGINAL TAG", "original-tag", "original_tag"],
      categories: ["maintainability", "logic_bug", "logic_bug"],
    });
    expect(result).toMatchObject({ bug_id: bugId, revision: 1, changed: [] });
    expect(storedState()).toEqual(before);
  });

  it("preserves partial-patch and omitted-field behavior", () => {
    const updatedPath = "read the corrected input path";
    expect(correct({ code_path: updatedPath, invariant: undefined, reproduction: undefined }))
      .toMatchObject({ bug_id: bugId, revision: 2, changed: ["code_path"] });
    expect(db.prepare("SELECT code_path,invariant,failure,reproduction,smallest_safe_fix FROM bugs WHERE ledger_id=? AND seq=1").get(ledgerId))
      .toEqual({
        code_path: updatedPath, invariant: original.invariant, failure: original.failure,
        reproduction: JSON.stringify(original.reproduction), smallest_safe_fix: original.smallest_safe_fix,
      });
    const before = storedState();
    expect(correct({ code_path: updatedPath, reproduction: undefined }, 2))
      .toMatchObject({ bug_id: bugId, revision: 2, changed: [] });
    expect(storedState()).toEqual(before);
  });
});

describe("direct title similarity threshold boundaries", () => {
  function similarityFixture() {
    const ledger = createLedger(db, { project_key: "direct-corrections", repo_path: project, name: "similarity" }).ledger_id;
    const ids = ["alpha bravo charlie", "alpha bravo charlie", "alpha bravo delta", "echo foxtrot golf"]
      .map(title => addBug(db, { ...original, ledger_id: ledger, title, location: { path: "app.ts", start_line: 1 } }).bug_id);
    return { ledger, ids };
  }

  it.each([NaN, Infinity, -Infinity, -Number.EPSILON, 1 + Number.EPSILON, null, "0.5", false])(
    "rejects invalid threshold %j without modifying records", value => {
      const { ledger } = similarityFixture();
      const before = storedState();
      expect(() => findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: value as number }))
        .toThrowError(expect.objectContaining({ code: "INVALID_FILTER", field: "min_title_similarity" }));
      expect(storedState()).toEqual(before);
    },
  );

  it.each([
    { threshold: undefined, count: 3 },
    { threshold: 0, count: 6 },
    { threshold: 0.1, count: 3 },
    { threshold: 1, count: 1 },
  ])("preserves threshold $threshold with the hand-derived title pairs", ({ threshold, count }) => {
    const { ledger, ids } = similarityFixture();
    const before = storedState();
    const expected = [
      { title_similarity: 1, bugs: [ids[0], ids[1]] },
      { title_similarity: 0.5, bugs: [ids[0], ids[2]] },
      { title_similarity: 0.5, bugs: [ids[1], ids[2]] },
      { title_similarity: 0, bugs: [ids[0], ids[3]] },
      { title_similarity: 0, bugs: [ids[1], ids[3]] },
      { title_similarity: 0, bugs: [ids[2], ids[3]] },
    ];
    const result = findSimilarBugs(db, { ledger_id: ledger, min_title_similarity: threshold });
    expect(result.total_pairs).toBe(count);
    expect(result.returned).toBe(count);
    expect(result.pairs.map(pair => ({ title_similarity: pair.title_similarity, bugs: pair.bugs.map(bug => bug.bug_id) })))
      .toEqual(expected.slice(0, count));
    expect(storedState()).toEqual(before);
  });
});

describe("direct array validation preserves complete database state", () => {
  function sparse(length: number, entries: [number, string][] = []): string[] {
    const values: string[] = [];
    values.length = length;
    for (const [index, value] of entries) values[index] = value;
    return values;
  }
  const invalidTags: { label: string; value: () => unknown[]; index: number; hole?: boolean }[] = [
    { label: "hole-only tags", value: () => sparse(1), index: 0, hole: true },
    { label: "leading hole", value: () => sparse(2, [[1, "pipeline"]]), index: 0, hole: true },
    { label: "mixed tags and a hole", value: () => sparse(3, [[0, "pipeline"], [2, "api"]]), index: 1, hole: true },
    { label: "explicit undefined", value: () => [undefined], index: 0 },
    { label: "null member", value: () => [null], index: 0 },
    { label: "numeric member", value: () => [42], index: 0 },
    { label: "object with trim", value: () => [{ trim: () => "API" }], index: 0 },
  ];

  it.each(invalidTags)("canonicalTags rejects $label with the offending index", ({ value, index, hole }) => {
    const input = value();
    if (hole) expect(Object.hasOwn(input, index)).toBe(false);
    expect(() => canonicalTags(input as string[])).toThrowError(expect.objectContaining({
      code: "INVALID_TAG", field: "tags", extra: { index },
    }));
  });

  it.each([null, 4, "pipeline"])("canonicalTags rejects a non-array container %j", value => {
    expect(() => canonicalTags(value as unknown as string[])).toThrowError(expect.objectContaining({
      code: "INVALID_TAG", field: "tags",
    }));
  });

  describe.each(["ledger", "bug", "item"] as const)("%s tags", kind => {
    it.each(invalidTags)("rejects $label without any committed rows, revisions or history", ({ value }) => {
      let operation: () => unknown;
      const tags = value() as string[];
      if (kind === "ledger") {
        operation = () => createLedger(db, { project_key: "direct-corrections", repo_path: project, name: "invalid tags", tags });
      } else if (kind === "bug") {
        operation = () => addBug(db, { ...original, ledger_id: ledgerId, location: { path: "app.ts", start_line: 1 }, tags });
      } else {
        const list = createList(db, { ledger_id: ledgerId, name: "tasks", actor_id: "fixture" });
        const item = addListItem(db, { list_id: list.list_id, content: "task", actor_id: "fixture", tags: ["original"] });
        const owner = db.prepare("SELECT revision FROM lists WHERE id=?").get(list.list_id) as { revision: number };
        operation = () => setItemTags(db, { item_id: item.item_id, list_id: list.list_id, tags,
          expected_list_revision: owner.revision, actor_id: "fixture" });
      }
      const before = db.serialize();
      let error: unknown;
      try { operation(); } catch (caught) { error = caught; }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toEqual(expect.objectContaining({ code: "INVALID_TAG", field: "tags" }));
      expect(db.inTransaction).toBe(false);
    });
  });

  it.each([
    { label: "hole-only", value: () => sparse(1) },
    { label: "mixed holes", value: () => sparse(3, [[0, "logic_bug"], [2, "maintainability"]]) },
    { label: "non-string", value: () => ["logic_bug", 12] },
  ])("rejects $label categories before saving a bug", ({ value }) => {
    const before = db.serialize();
    let error: unknown;
    try { addBug(db, { ...original, ledger_id: ledgerId, location: { path: "app.ts", start_line: 1 }, categories: value() as string[] }); }
    catch (caught) { error = caught; }
    expect(db.serialize().equals(before)).toBe(true);
    expect(error).toEqual(expect.objectContaining({ field: "categories" }));
    expect(db.inTransaction).toBe(false);
  });

  it.each([
    { label: "hole-only", value: () => sparse(1) },
    { label: "mixed holes", value: () => sparse(3, [[0, "Read the fixture."], [2, "Observe one."]]) },
    { label: "non-string", value: () => ["Read the fixture.", 12] },
  ])("rejects $label reproduction steps before saving a bug", ({ value }) => {
    const before = db.serialize();
    let error: unknown;
    try { addBug(db, { ...original, ledger_id: ledgerId, location: { path: "app.ts", start_line: 1 },
      reproduction: { ...original.reproduction, steps: value() as string[] } }); }
    catch (caught) { error = caught; }
    expect(db.serialize().equals(before)).toBe(true);
    expect(error).toEqual(expect.objectContaining({ field: "reproduction" }));
    expect(db.inTransaction).toBe(false);
  });

  it("retains dense canonical tag/category sets and ordered reproduction steps", () => {
    const tags = ["Pipeline", "API", "pipeline", " api "];
    expect(canonicalTags(tags)).toEqual(["api", "pipeline"]);
    const ledger = createLedger(db, { project_key: "direct-corrections", repo_path: project, name: "dense control", tags });
    const steps = ["Read the fixture.", "Observe one."];
    addBug(db, { ...original, ledger_id: ledger.ledger_id, location: { path: "app.ts", start_line: 1 }, tags,
      categories: ["MaintAINability", "logic bug", "logic_bug"], reproduction: { ...original.reproduction, steps } });
    expect(db.prepare("SELECT tags FROM ledgers WHERE id=?").get(ledger.ledger_id)).toEqual({ tags: '["api","pipeline"]' });
    const saved = db.prepare("SELECT tags,categories,reproduction FROM bugs WHERE ledger_id=?").get(ledger.ledger_id) as {
      tags: string; categories: string; reproduction: string;
    };
    expect(saved.tags).toBe('["api","pipeline"]');
    expect(saved.categories).toBe('["logic_bug","maintainability"]');
    expect(JSON.parse(saved.reproduction)).toEqual({ ...original.reproduction, steps });
    const list = createList(db, { ledger_id: ledger.ledger_id, name: "tasks", actor_id: "fixture" });
    const item = addListItem(db, { list_id: list.list_id, content: "task", actor_id: "fixture", tags });
    const owner = db.prepare("SELECT revision FROM lists WHERE id=?").get(list.list_id) as { revision: number };
    const before = db.serialize();
    expect(setItemTags(db, { item_id: item.item_id, list_id: list.list_id, tags: ["API", "pipeline"],
      expected_list_revision: owner.revision, actor_id: "fixture" })).toMatchObject({ changed: false, tags: ["api", "pipeline"] });
    expect(db.serialize().equals(before)).toBe(true);
  });
});

describe("category replacement rejects sparse direct-operation inputs", () => {
  type Writer = "editBug" | "verifyBug" | "correctBug";

  function pendingBug() {
    return addBug(db, { ...original, ledger_id: ledgerId, title: "Pending category replacement",
      location: { path: "app.ts", start_line: 1 }, verdict: undefined, verdict_rationale: undefined,
      counter_evidence: undefined }).bug_id;
  }
  function replacement(writer: Writer, categories: string[]) {
    if (writer === "verifyBug") {
      const pending = pendingBug();
      return { target: pending, actor: "category-reviewer", run: () => verifyBug(db, {
        ledger_id: ledgerId, bug_id: pending, expected_revision: 1, actor_id: "category-reviewer", verdict: "confirmed",
        rationale: "The returned value violates the invariant.", counter_evidence: "No alternate path returns zero.",
        severity: "high", categories,
      }) };
    }
    if (writer === "correctBug") {
      return { target: bugId, actor: "administrator", run: () => correct({ ...combinedPatch(),
        verdict: "partial", verdict_rationale: "The revised classification applies to one path.",
        counter_evidence: "Other paths satisfy the invariant.", severity: "high", confidence: "medium", categories,
      }) };
    }
    return { target: bugId, actor: "category-editor", run: () => editBug(db, {
      ledger_id: ledgerId, bug_id: bugId, actor_id: "category-editor", force: true,
      reason: "Revise the classification with supporting evidence.", verdict: "partial",
      verdict_rationale: "The revised classification applies to one path.", counter_evidence: "Other paths satisfy the invariant.",
      resolution: "already_fixed", severity: "high", confidence: "medium", categories,
      title: "Revised category finding", tags: ["changed_tag"],
    }) };
  }
  function seq(id: string): number {
    return Number(id.slice(id.lastIndexOf("-") + 1));
  }

  describe.each(["editBug", "verifyBug", "correctBug"] as const)("%s", writer => {
    it.each([false, true])("rejects sparse categories, mixed=%s, and rolls back every requested change", mixed => {
      const categories: string[] = [];
      categories.length = mixed ? 3 : 1;
      if (mixed) { categories[0] = "security"; categories[2] = "performance"; }
      expect(Object.hasOwn(categories, mixed ? 1 : 0)).toBe(false);
      const operation = replacement(writer, categories);
      const before = db.serialize();
      let error: unknown;
      try { operation.run(); } catch (caught) { error = caught; }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toEqual(expect.objectContaining({ field: "categories" }));
      expect(db.inTransaction).toBe(false);
    });

    const invalidContainers: { label: string; value: unknown }[] = [
      { label: "empty array", value: [] },
      { label: "null", value: null },
      { label: "string", value: "security" },
      { label: "array-like object", value: { 0: "security", length: 1 } },
    ];
    it.each(invalidContainers)("rejects $label category replacements without retaining earlier edits", ({ value }) => {
      const operation = replacement(writer, value as string[]), before = db.serialize();
      let error: unknown;
      try { operation.run(); } catch (caught) { error = caught; }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toEqual(expect.objectContaining({ field: "categories" }));
      expect(db.inTransaction).toBe(false);
    });

    it.each(["[]", "[null]", "{malformed", '["unknown_category"]'])(
      "repairs stored categories %j using a valid replacement and retains the original audit value", stored => {
        const operation = replacement(writer, ["security", "Performance", "SECURITY"]), targetSeq = seq(operation.target);
        db.prepare("UPDATE bugs SET categories=? WHERE ledger_id=? AND seq=?").run(stored, ledgerId, targetSeq);
        expect(operation.run().bug_id).toBe(operation.target);
        expect(db.prepare("SELECT categories,revision FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, targetSeq))
          .toEqual({ categories: '["performance","security"]', revision: writer === "editBug" ? 1 : 2 });
        expect(db.prepare("SELECT old_value,new_value,actor FROM edit_log WHERE ledger_id=? AND bug_seq=? AND field='categories'")
          .all(ledgerId, targetSeq)).toEqual([{
          old_value: stored, new_value: '["performance","security"]', actor: operation.actor,
        }]);
        expect(db.inTransaction).toBe(false);
      },
    );

    it("accepts dense canonical replacements through the same verdict and force guards", () => {
      const operation = replacement(writer, ["security", "Performance", "SECURITY"]);
      const result = operation.run();
      expect(result.bug_id).toBe(operation.target);
      const row = db.prepare(`SELECT categories,severity,confidence,original_severity,verdict,resolution,
        verifier_actor,verified_at,resolver_actor,resolved_at,revision FROM bugs WHERE ledger_id=? AND seq=?`)
        .get(ledgerId, seq(operation.target)) as Record<string, unknown>;
      expect(row).toMatchObject({ categories: '["performance","security"]', severity: "high", original_severity: "low",
        confidence: writer === "verifyBug" ? "high" : "medium", verdict: writer === "verifyBug" ? "confirmed" : "partial",
        verifier_actor: operation.actor, verified_at: expect.any(String), revision: writer === "editBug" ? 1 : 2,
        resolution: writer === "verifyBug" ? "open" : "already_fixed" });
      if (writer === "verifyBug") expect(row).toMatchObject({ resolver_actor: null, resolved_at: null });
      else expect(row).toMatchObject({ resolver_actor: operation.actor, resolved_at: expect.any(String) });
      expect(db.prepare("SELECT old_value,new_value FROM edit_log WHERE ledger_id=? AND bug_seq=? AND field='categories'")
        .all(ledgerId, seq(operation.target))).toEqual([{
        old_value: '["logic_bug","maintainability"]', new_value: '["performance","security"]',
      }]);
    });
  });

  it.each(["editBug", "correctBug"] as const)("keeps dense reordering/re-casing a complete %s no-op", writer => {
    const categories = ["Maintainability", "logic bug", "logic_bug"], before = db.serialize();
    const result = writer === "editBug"
      ? editBug(db, { ledger_id: ledgerId, bug_id: bugId, actor_id: "category-editor", categories })
      : correct({ categories });
    expect(result.changed).toEqual([]);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it("keeps unchanged categories out of history while verifying a genuinely pending bug", () => {
    const pending = pendingBug(), originalCategories = '["logic_bug","maintainability"]';
    const result = verifyBug(db, { ledger_id: ledgerId, bug_id: pending, expected_revision: 1, actor_id: "category-reviewer",
      verdict: "confirmed", rationale: "The fixture returns the wrong value.", counter_evidence: "No zero-return path exists.",
      categories: ["Maintainability", "logic bug", "logic_bug"] });
    expect(result).toMatchObject({ bug_id: pending, revision: 2, verdict: "confirmed" });
    expect(db.prepare("SELECT categories,verifier_actor FROM bugs WHERE ledger_id=? AND seq=?").get(ledgerId, seq(pending)))
      .toEqual({ categories: originalCategories, verifier_actor: "category-reviewer" });
    expect(db.prepare("SELECT field FROM edit_log WHERE ledger_id=? AND bug_seq=? ORDER BY rowid").all(ledgerId, seq(pending)))
      .toEqual([{ field: "verdict" }]);
  });
});

describe("direct bug mutations require meaningful literal actor labels", () => {
  const operations = ["addBug", "editBug", "closeBug", "appendBugNote", "correctBug", "verifyBug", "resolveBug", "reopenBug"] as const;
  type Operation = typeof operations[number];
  function mutation(kind: Operation, actorId: string): () => { bug_id: string } {
    if (kind === "addBug") return () => addBug(db, { ...original, ledger_id: ledgerId,
      location: { path: "app.ts", start_line: 1 }, actor_id: actorId });
    if (kind === "editBug") return () => editBug(db, {
      ledger_id: ledgerId, bug_id: bugId, actor_id: actorId, severity: "high",
    });
    if (kind === "closeBug") return () => closeBug(db, {
      ledger_id: ledgerId, bug_id: bugId, actor_id: actorId, resolution: "already_fixed",
      commit_hash: "verified-fix", resolution_reason: "A prior repair already fixed the finding.",
    });
    if (kind === "appendBugNote") return () => appendBugNote(db, {
      ledger_id: ledgerId, bug_id: bugId, actor_id: actorId, text: "Additional observed behavior.",
    });
    if (kind === "correctBug") return () => correctBug(db, {
      ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actorId,
      override_reason: "Correct the recorded path.", changes: { code_path: "read the corrected input path" },
    });
    if (kind === "verifyBug") {
      const pending = addBug(db, { ...original, ledger_id: ledgerId, title: "Pending actor validation",
        location: { path: "app.ts", start_line: 1 }, verdict: undefined, verdict_rationale: undefined,
        counter_evidence: undefined }).bug_id;
      return () => verifyBug(db, { ledger_id: ledgerId, bug_id: pending, expected_revision: 1, actor_id: actorId,
        verdict: "confirmed", rationale: "The fixture violates its invariant.", counter_evidence: "No alternate path returns zero." });
    }
    if (kind === "resolveBug") return () => resolveBug(db, {
      ledger_id: ledgerId, bug_id: bugId, expected_revision: 1, actor_id: actorId, resolution: "already_fixed",
      commit_hash: "verified-fix", resolution_reason: "A prior repair already fixed the finding.",
    });
    const closed = resolveBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: 1,
      actor_id: "fixture-closer", resolution: "already_fixed", resolution_reason: "Prepare an actual reopening." });
    return () => reopenBug(db, { ledger_id: ledgerId, bug_id: bugId, expected_revision: closed.revision,
      actor_id: actorId, reason: "The finding remains reproducible." });
  }

  describe.each(operations)("%s", kind => {
    it.each(["", " \t\n"])("rejects actor_id=%j without changing records, attribution, revisions or history", actorId => {
      const operation = mutation(kind, actorId), before = db.serialize();
      let error: unknown;
      try { operation(); } catch (caught) { error = caught; }
      expect(db.serialize().equals(before)).toBe(true);
      expect(error).toEqual(expect.objectContaining({ field: "actor_id" }));
      expect(db.inTransaction).toBe(false);
    });

    it("preserves valid actor labels literally, including outer whitespace", () => {
      const actorId = " Actor-Label \t", operation = mutation(kind, actorId);
      const last = (table: string) => (db.prepare(`SELECT COALESCE(MAX(rowid),0) AS last FROM ${table}`).get() as { last: number }).last;
      const edit = last("edit_log"), note = last("bug_notes"), event = last("bug_events");
      const result = operation();
      const actors = [
        ...db.prepare("SELECT actor FROM edit_log WHERE rowid>?").all(edit),
        ...db.prepare("SELECT actor FROM bug_notes WHERE rowid>?").all(note),
        ...db.prepare("SELECT actor_id AS actor FROM bug_events WHERE rowid>?").all(event),
      ] as { actor: string }[];
      expect(actors.length).toBeGreaterThan(0);
      for (const entry of actors) expect(entry.actor).toBe(actorId);
      const bug = db.prepare(`SELECT reporter_actor,verifier_actor,resolver_actor,resolved_at,code_path,severity
        FROM bugs WHERE ledger_id=? AND COALESCE(public_id,'B-'||printf('%03d',seq))=?`)
        .get(ledgerId, result.bug_id) as Record<string, unknown>;
      if (kind === "addBug") expect(bug).toMatchObject({ reporter_actor: actorId, verifier_actor: actorId });
      if (kind === "verifyBug") expect(bug.verifier_actor).toBe(actorId);
      if (kind === "closeBug" || kind === "resolveBug") expect(bug.resolver_actor).toBe(actorId);
      if (kind === "reopenBug") expect(bug).toMatchObject({ resolver_actor: null, resolved_at: null });
      if (kind === "correctBug") expect(bug.code_path).toBe("read the corrected input path");
      if (kind === "editBug") expect(bug.severity).toBe("high");
    });
  });
});
