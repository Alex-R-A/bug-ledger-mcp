import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addBug, addListItem, appendBugNote, createLedger, createList, removeListItem } from "../src/ops.js";
import { addRelatedLink, listRelatedLinks, moveBug, removeRelatedLink, type RecordEndpoint } from "../src/extended-ops.js";

let work: string, project: string, db: Db, ownerLedger: string, targetLedger: string, owner: RecordEndpoint;
let bugNumber: number;
const FIRST = "R-4000000000000000";
const LAST = "R-8000000000000000";
const EARLIER = "R-1000000000000000";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-related-pagination-"));
  project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "return value + 1;\n");
  db = openDb(join(work, "ledger.db"));
  ownerLedger = createLedger(db, { project_key: "fixture", repo_path: project, name: "owner" }).ledger_id;
  targetLedger = createLedger(db, { project_key: "fixture", repo_path: project, name: "target" }).ledger_id;
  bugNumber = 0;
  owner = bug();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(work, { recursive: true, force: true });
});

function bug(): RecordEndpoint {
  const found = addBug(db, {
    ledger_id: ownerLedger, title: `fixture finding ${++bugNumber}`, location: { path: "app.ts", start_line: 1 },
    code_path: "fixture path", invariant: "fixture invariant", failure: "fixture failure", evidence: "private fixture evidence",
    reproduction: { steps: ["inspect fixture"], observed: "one", expected: "zero" }, smallest_safe_fix: "fixture correction",
    severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture", model: "synthetic/fixture",
    verdict: "confirmed", verdict_rationale: "fixture assessment", counter_evidence: "fixture alternatives",
  });
  return { kind: "bug", ledger_id: ownerLedger, record_id: found.bug_id };
}

function link(target: RecordEndpoint, fixedId: string, source = owner): string {
  const created = addRelatedLink(db, { left: source, right: target, actor_id: "fixture" });
  // Choose valid IDs only in this disposable fixture to force insertion order.
  db.prepare("UPDATE record_links SET id=? WHERE id=?").run(fixedId, created.link_id);
  return fixedId;
}

function initialPage() {
  const one = bug(), two = bug();
  link(one, FIRST); link(two, LAST);
  const page = listRelatedLinks(db, { ...owner, limit: 1 });
  expect(page).toMatchObject({ total: 2, returned: 1 });
  expect(page.links[0].link_id).toBe(FIRST);
  expect(page.next_cursor).not.toBeNull();
  return { one, two, page, cursor: page.next_cursor! };
}

function continueFrom(cursor: string) {
  return listRelatedLinks(db, { ...owner, cursor, limit: 1 });
}

function rewriteCursor(cursor: string, changes: Record<string, unknown>): string {
  const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  return Buffer.from(JSON.stringify({ ...parsed, ...changes })).toString("base64url");
}

describe("related-link pagination changes", () => {
  it("continues static results, allows a new limit, and retains owner mismatch errors", () => {
    const { one, page, cursor } = initialPage();
    const last = listRelatedLinks(db, { ...owner, cursor, limit: 2 });
    expect(last).toMatchObject({ total: 2, returned: 1, next_cursor: null });
    expect([...page.links, ...last.links].map(row => row.link_id)).toEqual([FIRST, LAST]);
    expect(() => listRelatedLinks(db, { ...one, cursor, limit: 1 }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH", field: "cursor" }));
  });

  it("rejects an inserted matching link that sorts before the cursor", () => {
    const { cursor } = initialPage();
    link(bug(), EARLIER);
    expect(() => continueFrom(cursor)).toThrowError(expect.objectContaining({ code: "CURSOR_STALE", field: "cursor", retry: "after_refresh" }));
    const fresh = listRelatedLinks(db, owner);
    expect(fresh.links.map(row => row.link_id)).toEqual([EARLIER, FIRST, LAST]);
  });

  it("rejects a deletion from the matching set", () => {
    const { cursor } = initialPage();
    removeRelatedLink(db, { link_id: FIRST, actor_id: "fixture" });
    expect(() => continueFrom(cursor)).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("rejects a same-count replacement rather than relying on totals", () => {
    const { cursor } = initialPage();
    removeRelatedLink(db, { link_id: LAST, actor_id: "fixture" });
    link(bug(), EARLIER);
    expect(listRelatedLinks(db, owner).total).toBe(2);
    expect(() => continueFrom(cursor)).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("allows changed displayed link metadata when membership is unchanged", () => {
    const { cursor } = initialPage();
    db.prepare("UPDATE record_links SET actor_id='another actor' WHERE id=?").run(LAST);
    expect(continueFrom(cursor).links[0]).toMatchObject({ link_id: LAST, actor_id: "another actor" });
  });

  it("keeps endpoint titles live when membership is unchanged", () => {
    const { two, cursor } = initialPage();
    db.prepare("UPDATE bugs SET title='changed title' WHERE ledger_id=? AND public_id IS NULL AND seq=?")
      .run(two.ledger_id, Number(two.record_id.slice(2)));
    const view = continueFrom(cursor).links[0];
    expect([view.left.title, view.right.title]).toContain("changed title");
  });

  it("keeps endpoint addresses live after a move with unchanged link membership", () => {
    const { two, cursor } = initialPage();
    moveBug(db, { ledger_id: two.ledger_id, bug_id: two.record_id, target_ledger_id: targetLedger, expected_revision: 1, actor_id: "fixture" });
    const view = continueFrom(cursor).links[0];
    expect([view.left.ledger_id, view.right.ledger_id]).toContain(targetLedger);
  });

  it("keeps removed item availability live with unchanged link membership", () => {
    const list = createList(db, { ledger_id: ownerLedger, name: "tasks", actor_id: "fixture" }).list_id;
    const task = addListItem(db, { list_id: list, content: "fixture task", actor_id: "fixture" }).item_id;
    link(bug(), FIRST); link({ kind: "item", ledger_id: ownerLedger, record_id: task }, LAST);
    const page = listRelatedLinks(db, { ...owner, limit: 1 });
    removeListItem(db, { item_id: task, actor_id: "fixture" });
    const view = continueFrom(page.next_cursor!).links[0];
    expect([view.left.available, view.right.available]).toContain(false);
  });

  it("ignores unrelated links and unreturned notes or evidence without reading evidence bodies", () => {
    const { two, cursor } = initialPage();
    link(bug(), EARLIER, bug());
    appendBugNote(db, { ledger_id: two.ledger_id, bug_id: two.record_id, actor_id: "fixture", text: "unreturned note" });
    db.prepare("UPDATE bugs SET evidence='different private evidence' WHERE ledger_id=?").run(ownerLedger);
    const prepare = vi.spyOn(db, "prepare");
    expect(continueFrom(cursor).links.map(row => row.link_id)).toEqual([LAST]);
    const sql = prepare.mock.calls.map(([statement]) => statement).join("\n");
    expect(sql).not.toMatch(/bug_notes|attachments|data_json|evidence|old_value_json/);
  });

  it.each([undefined, null, "", "bad", "F".repeat(64), 42])("rejects missing or malformed fingerprints: %s", (fingerprint) => {
    const { cursor } = initialPage();
    const invalid = rewriteCursor(cursor, { fingerprint });
    expect(() => continueFrom(invalid))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor", retry: "after_refresh" }));
    expect(() => continueFrom(invalid)).toThrow(/Restart without a cursor/);
  });

  it("rejects malformed positions even when their fingerprint is valid", () => {
    const { cursor } = initialPage();
    expect(() => continueFrom(rewriteCursor(cursor, { after: ["not-a-link-id"] })))
      .toThrowError(expect.objectContaining({ code: "INVALID_CURSOR", field: "cursor" }));
  });
});
