import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19,
  backfillLegacyProjects, migrateDuplicateEdgesToUid, migrateQueueItemsToParking, openDb, type Db,
} from "../src/db.js";
import { searchAttachments } from "../src/discovery.js";
import { getCompactBugs } from "../src/compact-reads.js";
import { searchCompactBugs } from "../src/compact-search.js";
import { moveBug } from "../src/extended-ops.js";
import { listAttachments, readAttachment } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";

let work = "";
afterEach(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function attachmentIds(db: Db, ledger_id: string, bug_id: string): string[] {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = listAttachments(db, { ledger_id, bug_id, limit: 1, ...(cursor === undefined ? {} : { cursor }) });
    ids.push(...page.attachments.map(value => value.attachment_id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  return ids.sort();
}

describe("legacy bug attachment owners", () => {
  it("lists and transfers every accepted owner spelling without moving another bug's evidence", async () => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-legacy-attachments-")));
    const sourcePath = join(work, "source.db"), destination = join(work, "copy.db");
    writeFileSync(join(work, "app.ts"), "fixture\n");
    const source = new Database(sourcePath);
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.exec(ADDITIONS_13_TO_14);
    const at = "2026-01-01T00:00:00.000Z";
    for (const ledger of ["L-A", "L-B"]) source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,'legacy_attachments',?,?,?)")
      .run(ledger, work, ledger, at);
    for (const [ledger, seq] of [["L-A", 1], ["L-A", 2], ["L-B", 1]] as const) {
      source.prepare(`INSERT INTO bugs(ledger_id,seq,title,code_path,invariant,failure,evidence,reproduction,smallest_safe_fix,severity,confidence,categories,reporter_actor,created_at)
        VALUES(?,?,?,'path','invariant','failure','evidence','{}','fix','low','high','[]','fixture',?)`).run(ledger, seq, `bug ${ledger} ${seq}`, at);
      source.prepare("INSERT INTO bug_locations(ledger_id,bug_seq,idx,path,start_line,end_line,excerpt,content_hash) VALUES(?,?,0,'app.ts',1,1,'fixture','hash')")
        .run(ledger, seq);
    }
    const insert = source.prepare(`INSERT INTO attachments(id,ledger_id,subject_kind,subject_id,name,content,char_length,byte_length,content_hash,created_at,created_by)
      VALUES(?,'L-A','bug',?,'proof',?,?,?,?,?,'fixture')`);
    for (const [index, owner] of ["B-001", "B1", " b0001 ", "00001", "B2"].entries()) {
      const content = `evidence-${index}`, hash = createHash("sha256").update(content).digest("hex");
      insert.run(`A-${index}`, owner, content, content.length, Buffer.byteLength(content), hash, at);
    }
    source.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(source);
    source.exec(ADDITIONS_16_TO_17); source.exec(ADDITIONS_17_TO_18);
    source.pragma("foreign_keys = OFF");
    source.transaction(() => {
      migrateQueueItemsToParking(source); source.exec(ADDITIONS_18_TO_19);
      backfillLegacyProjects(source); source.pragma("user_version = 19");
    }).immediate();
    source.pragma("foreign_keys = ON");
    expect(source.pragma("foreign_key_check")).toEqual([]);
    source.close();
    expect(await copyUpgradeDb({ source: sourcePath, destination, writers_paused: true })).toMatchObject({ source_version: 19 });
    const db = openDb(destination, { initialize: false });
    try {
      const expected = ["A-0", "A-1", "A-2", "A-3"];
      const references = [{ ledger_id: "L-A", bug_id: "B-001" }, { ledger_id: "L-A", bug_id: "B-002" }, { ledger_id: "L-B", bug_id: "B-001" }];
      const spy = vi.spyOn(db, "prepare");
      try {
        const batch = getCompactBugs(db, { references, fields: ["evidence_counts"] });
        expect(batch.outcomes).toMatchObject([4, 1, 0].map(attachments => ({ evidence_counts: { notes: 0, attachments } })));
        expect(spy.mock.calls.filter(([sql]) => sql.includes("FROM attachments"))).toHaveLength(2);
        spy.mockClear();
        const page = searchCompactBugs(db, { ledger_ids: ["L-A"], fields: ["evidence_counts"] });
        expect(page.bugs).toHaveLength(2);
        expect(page.bugs).toContainEqual(expect.objectContaining({ bug_id: "B-001", evidence_counts: { notes: 0, attachments: 4 } }));
        expect(spy.mock.calls.filter(([sql]) => sql.includes("FROM attachments"))).toHaveLength(1);
      } finally { spy.mockRestore(); }
      expect(attachmentIds(db, "L-A", "B-001")).toEqual(expected);
      expect(searchAttachments(db, { ledger_ids: ["L-A"], query: "proof", owner: { ledger_id: "L-A", kind: "bug", record_id: "B-001" } }).total).toBe(4);
      const moved = moveBug(db, { ledger_id: "L-A", bug_id: "B-001", target_ledger_id: "L-B", expected_revision: 1, actor_id: "fixture" });
      expect(moved).toMatchObject({ moved: true, bug_id: "B-002" });
      expect(attachmentIds(db, "L-B", moved.bug_id)).toEqual(expected);
      expect(attachmentIds(db, "L-A", "B-002")).toEqual(["A-4"]);
      expect(searchAttachments(db, { ledger_ids: ["L-A", "L-B"], query: "proof" }).total).toBe(5);
      expect(searchAttachments(db, { ledger_ids: ["L-B"], query: "proof", owner: { ledger_id: "L-B", kind: "bug", record_id: moved.bug_id } }).total).toBe(4);
      for (const [index, id] of expected.entries()) {
        expect(readAttachment(db, { attachment_id: id })).toMatchObject({ ledger_id: "L-B", subject_id: moved.bug_id, value: `evidence-${index}` });
      }
      expect(readAttachment(db, { attachment_id: "A-4" })).toMatchObject({ ledger_id: "L-A", subject_id: "B-002", value: "evidence-4" });
    } finally { db.close(); }
    const original = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try { expect(original.prepare("SELECT subject_id FROM attachments WHERE id='A-1'").get()).toEqual({ subject_id: "B1" }); }
    finally { original.close(); }
  });
});
