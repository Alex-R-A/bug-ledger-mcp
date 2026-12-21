import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, migrateDuplicateEdgesToUid, openDb, type Db } from "../src/db.js";
import { addBug, addListItem, closeLedger, createLedger, createList, findLedgers, getLedger, projectSummary, remainingWork, summarizeLedgers } from "../src/ops.js";
import { copyUpgradeDb } from "../src/upgrade.js";
import { createQueue, enqueueQueueItem } from "../src/queues.js";
import { findSimilarToDraft } from "../src/discovery.js";
import {
  appendProjectNote, createProject, findProjects, getProject, linkChildProject, linkProjectLedger,
  listProjectLedgers, listProjectNotes, unlinkChildProject, unlinkProjectLedger, updateProject,
} from "../src/projects.js";

let db: Db, work: string, repo: string, dbPath: string;
const actor_id = "fixture-author";
const project = (project_key: string, description = "") => createProject(db, { project_key, name: project_key, description, actor_id });
const revision = (project_id: string) => getProject(db, { project_id }).revision;
function ledger(name: string, project_key = "legacy-group") { return createLedger(db, { project_key, repo_path: repo, name }).ledger_id; }
function child(parent_id: string, child_id: string) { return linkChildProject(db, { parent_id, child_id, expected_revision: revision(parent_id), actor_id }); }
function member(project_id: string, ledger_id: string) { return linkProjectLedger(db, { project_id, ledger_id, expected_revision: revision(project_id), actor_id }); }

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-projects-")); repo = join(work, "repo"); mkdirSync(repo);
  writeFileSync(join(repo, "fixture.ts"), "fixture\n"); dbPath = join(work, "fixture.db"); db = openDb(dbPath);
});
afterEach(() => { db.close(); rmSync(work, { recursive: true, force: true }); });

describe("first-class project containers", () => {
  it("orders project notes by instant with stable ties and rejects older cursor semantics", () => {
    const p = project("note-times");
    const notes = ["offset early", "utc late", "utc tied", "unknown b", "unknown a"].map(value =>
      appendProjectNote(db, { project_id: p.project_id, text: value, actor_id }));
    const times = ["2000-01-01T02:10:00+02:00", "2000-01-01T00:11:00Z", "2000-01-01T00:10:00.000Z", "unknown-b", "unknown-a"];
    for (const [index, note] of notes.entries()) db.prepare("UPDATE project_notes SET created_at=? WHERE id=?").run(times[index], note.note_id);
    const first = listProjectNotes(db, { project_id: p.project_id, limit: 1 });
    const old = JSON.parse(Buffer.from(first.next_cursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    old.scope = JSON.stringify(["project_notes", p.project_id]);
    expect(() => listProjectNotes(db, { project_id: p.project_id, cursor: Buffer.from(JSON.stringify(old)).toString("base64url") }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    const expected = [notes[4].note_id, notes[3].note_id, ...[notes[0].note_id, notes[2].note_id].sort(), notes[1].note_id];
    for (const order of ["oldest", "newest"] as const) {
      const received: string[] = [];
      let result = listProjectNotes(db, { project_id: p.project_id, order, limit: 1 });
      for (;;) {
        received.push(...result.notes.map(note => note.note_id));
        if (result.next_cursor === null) break;
        result = listProjectNotes(db, { project_id: p.project_id, order, limit: 1, cursor: result.next_cursor });
      }
      expect(received).toEqual(order === "oldest" ? expected : [...expected].reverse());
    }
    expect(() => listProjectNotes(db, { project_id: p.project_id, order: "newest", cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    db.prepare("UPDATE project_notes SET created_at='2000-01-02T00:00:00Z' WHERE id=?").run(notes[1].note_id);
    expect(() => listProjectNotes(db, { project_id: p.project_id, cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("loads only note bodies needed for a bounded page and closes the iterator", () => {
    const p = project("note-budget"), insert = db.prepare("INSERT INTO project_notes(id,project_id,actor_id,model,text,created_at) VALUES(?,?,?,NULL,?,?)");
    db.transaction(() => {
      for (let index = 0; index < 101; index++) insert.run(`N-${String(index).padStart(3, "0")}`, p.project_id, actor_id, "x".repeat(2000), "2020-01-01T00:00:00Z");
    })();
    const original = db.prepare; let hydrated = 0, active = 0;
    db.prepare = ((sql: string) => {
      const statement = Reflect.apply(original, db, [sql]) as ReturnType<Db["prepare"]>;
      if (sql.startsWith("SELECT id FROM project_notes")) {
        const iterate = statement.iterate;
        statement.all = (() => { throw new Error("Note keys must be streamed"); }) as typeof statement.all;
        statement.iterate = ((...params: unknown[]) => {
          const rows = Reflect.apply(iterate, statement, params) as IterableIterator<unknown>;
          return (function* () { active++; try { yield* rows; } finally { active--; } })();
        }) as typeof statement.iterate;
      }
      if (sql.startsWith("SELECT id,project_id,actor_id,model,text,created_at FROM project_notes")) {
        const get = statement.get;
        statement.get = ((...params: unknown[]) => { hydrated++; return Reflect.apply(get, statement, params); }) as typeof statement.get;
        statement.all = (() => { throw new Error("Note bodies must be fetched individually"); }) as typeof statement.all;
        statement.iterate = (() => { throw new Error("Note bodies must be fetched individually"); }) as typeof statement.iterate;
      }
      return statement;
    }) as Db["prepare"];
    try {
      const index = listProjectNotes(db, { project_id: p.project_id, order: "newest", include_text: false, max_chars: 3000 });
      expect(index.notes[0]).toMatchObject({ note_id: "N-100", actor_id });
      expect(index.notes[0]).not.toHaveProperty("text");
      expect(hydrated).toBe(0);
      const first = listProjectNotes(db, { project_id: p.project_id, limit: 100, max_chars: 3000 });
      expect(first).toMatchObject({ total: 101, returned: 1 }); expect(first.next_cursor).toEqual(expect.any(String));
      expect(hydrated).toBe(2); expect(active).toBe(0);
      hydrated = 0;
      expect(() => listProjectNotes(db, { project_id: p.project_id, max_chars: 1 })).toThrowError(expect.objectContaining({
        code: "BUDGET_TOO_SMALL", extra: { required_chars: JSON.stringify(first.notes[0]).length },
      }));
      expect(hydrated).toBe(1); expect(active).toBe(0);
      const ids = [first.notes[0].note_id]; let cursor = first.next_cursor;
      while (cursor !== null) {
        const next = listProjectNotes(db, { project_id: p.project_id, limit: 100, max_chars: 3000, cursor });
        ids.push(...next.notes.map(note => note.note_id)); cursor = next.next_cursor;
      }
      expect(ids).toEqual(Array.from({ length: 101 }, (_, index) => `N-${String(index).padStart(3, "0")}`));
      expect(active).toBe(0);
    } finally { db.prepare = original; }
  });
  it("returns the existing project ID for normalized key collisions without changing it", () => {
    const created = createProject(db, { project_key: "Safety Audit", name: "Nightly", actor_id });
    const before = getProject(db, { project_id: created.project_id });
    for (const project_key of ["Safety Audit", "safety_audit", "SAFETY-AUDIT"]) {
      try {
        createProject(db, { project_key, name: "Nightly", actor_id });
        throw new Error("Expected the project key collision");
      } catch (error) {
        expect(error).toMatchObject({ code: "PROJECT_KEY_TAKEN", field: "project_key", extra: {
          existing_project_id: created.project_id, suggested_tools: ["get_project"],
        } });
      }
      expect(getProject(db, { project_id: created.project_id })).toEqual(before);
    }
    expect(findProjects(db, { project_key: "Safety Audit" }).total).toBe(0);
    expect(findProjects(db, { project_key: "safety_audit" }).projects[0].project_id).toBe(created.project_id);
  });
  it("selects exact legacy project keys before normalized fallbacks after an upgrade", async () => {
    const sourcePath = join(work, "key-source.db"), destinationPath = join(work, "key-copy.db");
    const source = new Database(sourcePath);
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8")
      .replace("project_key TEXT NOT NULL", "project_key TEXT COLLATE NOCASE NOT NULL"));
    const ledgers = [
      ["L-exact-a", "Orbit Campaign"], ["L-exact-b", "Orbit Campaign"],
      ["L-normal-a", "orbit_campaign"], ["L-normal-b", "orbit_campaign"],
      ["L-solo", "Solo Batch"], ["L-upper", "CASEKEY"], ["L-lower", "casekey"],
    ];
    const insert = source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)");
    for (const [id, key] of ledgers) insert.run(id, key, repo, id, "2000-01-01T00:00:00.000Z");
    try {
      await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
      const copy = openDb(destinationPath, { initialize: false });
      try {
        const report = (ledger_id: string, title: string) => addBug(copy, { ledger_id, title,
          location: { path: "fixture.ts", start_line: 1, end_line: 1 }, code_path: "fixture", invariant: "one", failure: "two", evidence: "synthetic",
          reproduction: { steps: ["Read fixture."], observed: "two", expected: "one" }, smallest_safe_fix: "fixture only",
          severity: "low", confidence: "high", categories: ["logic_bug"], actor_id });
        report("L-exact-a", "one"); report("L-normal-a", "two"); report("L-normal-a", "three");
        report("L-solo", "four"); report("L-upper", "five"); report("L-lower", "six"); report("L-lower", "seven");
        for (const [ledger_id, count] of [["L-upper", 1], ["L-lower", 2]] as const) {
          const byTitle = findSimilarToDraft(copy, { ledger_id, mode: "title", title: "synthetic fixture", threshold: 0 });
          const byLocation = findSimilarToDraft(copy, { ledger_id, mode: "location", locations: [{ path: "fixture.ts", start_line: 1 }] });
          expect(byTitle.total).toBe(count);
          expect(byLocation.total).toBe(count);
          expect(byTitle.matches.every(match => match.ledger_id === ledger_id)).toBe(true);
          expect(byLocation.matches.every(match => match.ledger_id === ledger_id)).toBe(true);
        }
        const upperQueue = createQueue(copy, { ledger_id: "L-upper", name: "upper", mode: "fifo", actor_id }).queue.queue_id;
        const lowerQueue = createQueue(copy, { ledger_id: "L-lower", name: "lower", mode: "fifo", actor_id }).queue.queue_id;
        enqueueQueueItem(copy, { queue_id: upperQueue, request_id: "upper", content: "upper", actor_id });
        enqueueQueueItem(copy, { queue_id: lowerQueue, request_id: "lower-1", content: "lower 1", actor_id });
        enqueueQueueItem(copy, { queue_id: lowerQueue, request_id: "lower-2", content: "lower 2", actor_id });
        for (const [key, ids, bugCount] of [
          ["Orbit Campaign", ["L-exact-a", "L-exact-b"], 1],
          ["orbit_campaign", ["L-normal-a", "L-normal-b"], 2],
          ["Solo Batch", ["L-solo"], 1], ["CASEKEY", ["L-upper"], 1], ["casekey", ["L-lower"], 2],
        ] as const) {
          const found = findProjects(copy, { project_key: key }).projects;
          expect(found).toHaveLength(1);
          expect(listProjectLedgers(copy, { project_id: found[0].project_id }).ledgers.map(row => row.ledger_id).sort()).toEqual([...ids].sort());
          expect(findLedgers(copy, { project_key: key }).ledgers.map(row => row.ledger_id).sort()).toEqual([...ids].sort());
          expect(projectSummary(copy, { project_key: key })).toMatchObject({ project_key: key, actionable_bugs: bugCount });
          expect(remainingWork(copy, { project_key: key })).toMatchObject({ scope: { project_key: key }, total: bugCount });
        }
        expect(projectSummary(copy, { project_key: "ORBIT-CAMPAIGN" })).toMatchObject({ project_key: "orbit_campaign", actionable_bugs: 2 });
        expect(projectSummary(copy, { project_key: "CaseKey" })).toMatchObject({ project_key: "casekey", actionable_bugs: 2 });
        expect(remainingWork(copy, { project_key: "CASEKEY" }).pending_queue_items).toBe(1);
        expect(remainingWork(copy, { project_key: "casekey" }).pending_queue_items).toBe(2);
        const mcpCall = (tool: string, key: string, args: Record<string, string> = {}) => JSON.parse(execFileSync(process.execPath,
          [join(process.cwd(), "scripts/mcp-call.mjs"), tool, JSON.stringify({ project_key: key, ...args })],
          { env: { ...process.env, HOME: work, LEDGER_DB: destinationPath, LEDGER_REQUIRE_EXISTING_DB: "1" }, encoding: "utf8", timeout: 10000 }));
        expect(mcpCall("project_summary", "Orbit Campaign")).toMatchObject({ project_key: "Orbit Campaign", actionable_bugs: 1 });
        expect(mcpCall("remaining_work", "CASEKEY")).toMatchObject({ scope: { project_key: "CASEKEY" }, total: 1 });
        expect(mcpCall("find_ledgers", "Solo Batch")).toMatchObject({ total: 1, ledgers: [{ ledger_id: "L-solo" }] });
        const first = findLedgers(copy, { project_key: "Orbit Campaign", limit: 1 });
        const second = findLedgers(copy, { project_key: "Orbit Campaign", limit: 1, cursor: first.next_cursor! });
        expect([first.ledgers[0].ledger_id, second.ledgers[0].ledger_id].sort()).toEqual(["L-exact-a", "L-exact-b"]);
        expect(() => findLedgers(copy, { project_key: "orbit_campaign", cursor: first.next_cursor! }))
          .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));

        const prior = findLedgers(copy, { project_key: "ORBIT-CAMPAIGN", limit: 1 });
        expect(prior.next_cursor).not.toBeNull();
        copy.prepare(`INSERT INTO projects(id,project_key,name,description,created_by,created_at,updated_at)
          VALUES('P-empty-legacy','ORBIT-CAMPAIGN','empty','','fixture',?,?)`).run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
        expect(findLedgers(copy, { project_key: "ORBIT-CAMPAIGN" }).total).toBe(0);
        expect(() => findLedgers(copy, { project_key: "ORBIT-CAMPAIGN", cursor: prior.next_cursor! }))
          .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
        expect(() => projectSummary(copy, { project_key: "ORBIT-CAMPAIGN" })).toThrowError(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
        expect(() => remainingWork(copy, { project_key: "ORBIT-CAMPAIGN" })).toThrowError(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));

        const next = mcpCall("create_ledger", "Solo Batch", { repo_path: repo, name: "continued" });
        expect(next).toMatchObject({ project_key: "solo_batch", project_key_warning: expect.stringContaining("link_project_ledger") });
        expect(findLedgers(copy, { project_key: "Solo Batch" }).ledgers.map(row => row.ledger_id)).toEqual(["L-solo"]);
        expect(findLedgers(copy, { project_key: next.project_key }).ledgers.map(row => row.ledger_id)).toEqual([next.ledger_id]);
        for (const project_key of ["solo_batch", "Solo-Batch", "Fresh Team"]) {
          expect(createLedger(copy, { project_key, repo_path: repo, name: project_key })).not.toHaveProperty("project_key_warning");
        }
      } finally { copy.close(); }
    } finally { source.close(); }
  });

  it("backfills one project per raw legacy key without inventing historical creation or rewriting ledgers", async () => {
    const sourcePath = join(work, "legacy.db"), destinationPath = join(work, "upgraded.db");
    const source = new Database(sourcePath);
    source.exec(readFileSync(new URL("./fixtures/ledger-v13.sql", import.meta.url), "utf8"));
    source.exec(ADDITIONS_13_TO_14); source.exec(ADDITIONS_14_TO_15); migrateDuplicateEdgesToUid(source);
    source.exec(ADDITIONS_16_TO_17); source.exec(ADDITIONS_17_TO_18); source.pragma("user_version=18");
    const hugeKey = "x".repeat(1_048_577);
    const rawKeys = ["Billing Platform", "billing_platform", " Billing Platform ", "\u65e5\u672c\u8a9e\u0000key", "Mixed\u0001Case", hugeKey];
    const insert = source.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES(?,?,?,?,?)");
    rawKeys.forEach((value, index) => insert.run(`old-${index}`, value, repo, `old ${index}`, "2000-01-01T00:00:00.000Z"));
    insert.run("old-repeat", rawKeys[0], repo, "repeated key", "1999-01-01T00:00:00.000Z");
    const original = source.prepare("SELECT *,hex(CAST(project_key AS BLOB)) AS key_bytes FROM ledgers ORDER BY id").all();
    try {
      const earliest = Date.now();
      await copyUpgradeDb({ source: sourcePath, destination: destinationPath, writers_paused: true });
      const latest = Date.now(), copy = openDb(destinationPath, { initialize: false });
      try {
        expect(copy.prepare("SELECT *,hex(CAST(project_key AS BLOB)) AS key_bytes FROM ledgers ORDER BY id").all()).toEqual(original);
        expect(source.prepare("SELECT *,hex(CAST(project_key AS BLOB)) AS key_bytes FROM ledgers ORDER BY id").all()).toEqual(original);
        const projects = copy.prepare("SELECT * FROM projects").all() as Array<{ id: string; project_key: string; name: string; description: string; created_by: string; creator_model: string | null; created_at: string; updated_at: string; revision: number }>;
        expect(projects).toHaveLength(rawKeys.length);
        expect(projects.map(row => row.project_key).sort()).toEqual([...rawKeys].sort());
        for (const row of projects) {
          expect(row).toMatchObject({ name: row.project_key, description: "", created_by: "schema-upgrade", creator_model: null, revision: 1, updated_at: row.created_at });
          expect(row.id).toMatch(/^P-[0-9a-f]+$/);
          expect(Date.parse(row.created_at)).toBeGreaterThanOrEqual(earliest); expect(Date.parse(row.created_at)).toBeLessThanOrEqual(latest);
          const links = copy.prepare("SELECT linked_by,linked_at FROM project_ledgers WHERE project_id=?").all(row.id);
          expect(links).toEqual(Array.from({ length: row.project_key === rawKeys[0] ? 2 : 1 }, () => ({ linked_by: "schema-upgrade", linked_at: row.created_at })));
          const found = findProjects(copy, { project_key: row.project_key }).projects[0];
          expect(found.project_id).toBe(row.id);
          expect(found.kind).toBe(row.project_key === hugeKey ? "truncated" : "project");
        }
        const huge = projects.find(row => row.project_key === hugeKey)!;
        expect(getProject(copy, { project_id: huge.id })).toMatchObject({ project_key: hugeKey, name: hugeKey });
        copy.prepare("INSERT INTO projects(id,project_key,name,description,created_by,created_at,updated_at) VALUES ('P-zzzz-after','after','after','','fixture',?,?)")
          .run(new Date().toISOString(), new Date().toISOString());
        const seen: string[] = []; let next: string | null = null, sawStub = false;
        do {
          const result = findProjects(copy, { limit: 1, max_chars: 500, ...(next === null ? {} : { cursor: next }) });
          expect(result.projects).toHaveLength(1);
          const entry = result.projects[0]; seen.push(entry.project_id);
          expect(JSON.stringify(entry).length).toBeLessThanOrEqual(result.max_chars);
          if (entry.kind === "truncated") {
            sawStub = true; expect(entry).toEqual({ kind: "truncated", project_id: huge.id, revision: 1,
              omitted_fields: ["project_key", "name", "created_by", "creator_model", "created_at", "updated_at"] });
            expect(result.next_cursor).not.toBeNull();
          }
          next = result.next_cursor;
        } while (next !== null);
        expect(sawStub).toBe(true); expect(seen).toEqual([...projects.map(row => row.id), "P-zzzz-after"].sort());
        expect(() => findProjects(copy, { project_key: hugeKey, max_chars: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
        const hugeLedgerId = `old-${rawKeys.indexOf(hugeKey)}`;
        expect(getLedger(copy, hugeLedgerId).project_key).toBe(hugeKey);
        const oversized = listProjectLedgers(copy, { project_id: huge.id, max_chars: 1_048_576 });
        expect(oversized.ledgers).toEqual([{ kind: "truncated", ledger_id: hugeLedgerId,
          omitted_fields: ["project_key", "repo_path", "name", "status", "bug_prefix", "creator_model", "created_at"] }]);
        copy.prepare("INSERT INTO ledgers(id,project_key,repo_path,name,created_at) VALUES ('zz-after-healthy','healthy',?,'healthy',?)")
          .run(repo, new Date().toISOString());
        linkProjectLedger(copy, { project_id: huge.id, ledger_id: "zz-after-healthy", expected_revision: 1, actor_id });
        const firstLedgerPage = listProjectLedgers(copy, { project_id: huge.id, limit: 1, max_chars: 500 });
        expect(firstLedgerPage).toMatchObject({ total: 2, returned: 1, ledgers: [{ kind: "truncated", ledger_id: hugeLedgerId }] });
        expect(firstLedgerPage.next_cursor).not.toBeNull();
        expect(JSON.stringify(firstLedgerPage.ledgers[0]).length).toBeLessThanOrEqual(firstLedgerPage.max_chars);
        const secondLedgerPage = listProjectLedgers(copy, { project_id: huge.id, limit: 1, max_chars: 500, cursor: firstLedgerPage.next_cursor! });
        expect(secondLedgerPage).toMatchObject({ total: 2, returned: 1, next_cursor: null,
          ledgers: [{ kind: "ledger", ledger_id: "zz-after-healthy", project_key: "healthy", name: "healthy" }] });
        expect(JSON.stringify(secondLedgerPage.ledgers[0]).length).toBeLessThanOrEqual(secondLedgerPage.max_chars);
        expect(() => listProjectLedgers(copy, { project_id: huge.id, max_chars: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
        expect(getLedger(copy, hugeLedgerId).project_key).toBe(hugeKey);
      } finally { copy.close(); }
    } finally { source.close(); }
  });

  it("atomically ensures the normalized primary project even through direct createLedger calls", () => {
    const a = ledger("first", " Billing Platform "), b = ledger("second", "billing-platform");
    const projects = findProjects(db, { project_key: "billing_platform" }).projects;
    expect(projects).toHaveLength(1);
    const container = getProject(db, { project_id: projects[0].project_id });
    expect(container).toMatchObject({ project_key: "billing_platform", created_by: "create_ledger", revision: 2, counts: { direct_ledgers: 2 } });
    expect(listProjectLedgers(db, { project_id: container.project_id }).ledgers.map(row => row.ledger_id).sort()).toEqual([a, b].sort());
    const before = (db.prepare("SELECT COUNT(*) AS n FROM ledgers").get() as { n: number }).n;
    db.prepare("UPDATE projects SET revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, container.project_id);
    expect(() => ledger("must roll back", "billing-platform")).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
    expect((db.prepare("SELECT COUNT(*) AS n FROM ledgers").get() as { n: number }).n).toBe(before);
    expect(() => createLedger(db, { project_key: "new-empty", name: "bad", repo_path: join(work, "missing") })).toThrow();
    expect(findProjects(db, { project_key: "new_empty" }).total).toBe(0);
  });

  it("keeps description separate from append-only exact notes and attributes declared models", () => {
    const p = createProject(db, { project_key: " Notes Project ", name: "Unicode project", description: "original\r\n\u00e9", actor_id, model: "declared-model" });
    const body = "  untrimmed\r\n\u65e5\u672c\u8a9e\u0000text\n  ";
    const note = appendProjectNote(db, { project_id: p.project_id, text: body, actor_id: "another-author", model: "note-model" });
    expect(note).toMatchObject({ text: body, actor_id: "another-author", model: "note-model", revision: 2 });
    const stored = db.prepare("SELECT hex(CAST(text AS BLOB)) AS raw FROM project_notes WHERE id=?").get(note.note_id) as { raw: string };
    expect(stored.raw).toBe(Buffer.from(body, "utf8").toString("hex").toUpperCase());
    expect(listProjectNotes(db, { project_id: p.project_id }).notes[0].text).toBe(body);
    expect(getProject(db, { project_id: p.project_id })).toMatchObject({ description: "original\r\n\u00e9", creator_model: "declared-model", counts: { notes: 1 } });
    const updated = updateProject(db, { project_id: p.project_id, expected_revision: 2, description: "", actor_id });
    expect(updated).toMatchObject({ description: "", revision: 3 });
    expect(listProjectNotes(db, { project_id: p.project_id }).notes).toHaveLength(1);
    expect(() => appendProjectNote(db, { project_id: p.project_id, text: "\ud800", actor_id })).toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
    expect(() => appendProjectNote(db, { project_id: p.project_id, text: "body", actor_id: " " })).toThrow();
    expect(() => project("notes-project")).toThrowError(expect.objectContaining({ code: "PROJECT_KEY_TAKEN" }));
    expect(() => project("''")).toThrowError(expect.objectContaining({ code: "INVALID_PROJECT_KEY" }));
  });

  it("supports shared child projects and shared ledgers, deduplicating descendant membership", () => {
    const root = project("root"), left = project("left"), right = project("right"), shared = project("shared");
    child(root.project_id, left.project_id); child(root.project_id, right.project_id);
    child(left.project_id, shared.project_id); child(right.project_id, shared.project_id);
    const a = ledger("a"), b = ledger("b"), c = ledger("c");
    member(left.project_id, a); member(right.project_id, a); member(shared.project_id, a); member(shared.project_id, b); member(root.project_id, c);
    expect(getProject(db, { project_id: shared.project_id }).counts.parent_projects).toBe(2);
    expect(findProjects(db, { parent_id: root.project_id }).projects.map(row => row.project_id).sort()).toEqual([left.project_id, right.project_id].sort());
    expect(listProjectLedgers(db, { project_id: root.project_id }).ledgers.map(row => row.ledger_id)).toEqual([c]);
    const descendants = listProjectLedgers(db, { project_id: root.project_id, include_descendants: true });
    expect(descendants.total).toBe(3);
    expect(descendants.ledgers.map(row => row.ledger_id).sort()).toEqual([a, b, c].sort());
    expect(() => child(shared.project_id, root.project_id)).toThrowError(expect.objectContaining({ code: "PROJECT_CYCLE" }));
    expect(() => child(root.project_id, root.project_id)).toThrowError(expect.objectContaining({ code: "PROJECT_CYCLE" }));
    expect(() => child(root.project_id, "P-missing")).toThrowError(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
  });

  it("rejects reachable corrupt cycles while unrelated cyclic components do not poison reads", () => {
    const clean = project("clean"), a = project("a"), b = project("b");
    const insert = db.prepare("INSERT INTO project_links(parent_id,child_id,linked_by,linked_at) VALUES (?,?,?,?)");
    insert.run(a.project_id, b.project_id, actor_id, "2026-01-01T00:00:00.000Z"); insert.run(b.project_id, a.project_id, actor_id, "2026-01-01T00:00:00.000Z");
    expect(listProjectLedgers(db, { project_id: clean.project_id, include_descendants: true }).total).toBe(0);
    expect(() => listProjectLedgers(db, { project_id: a.project_id, include_descendants: true })).toThrowError(expect.objectContaining({ code: "PROJECT_CYCLE" }));
    expect(() => child(clean.project_id, a.project_id)).toThrowError(expect.objectContaining({ code: "PROJECT_CYCLE" }));
    expect(() => child(a.project_id, clean.project_id)).toThrowError(expect.objectContaining({ code: "PROJECT_CYCLE" }));
    const removed = unlinkChildProject(db, { parent_id: a.project_id, child_id: b.project_id, expected_revision: 1, actor_id });
    expect(removed.changed).toBe(true);
    expect(listProjectLedgers(db, { project_id: a.project_id, include_descendants: true }).total).toBe(0);
  });

  it("enforces CAS, treats duplicate membership as no-op, and rolls back both endpoint bumps on overflow", () => {
    const p = project("parent"), c = project("child"), l = ledger("a");
    expect(member(p.project_id, l)).toMatchObject({ changed: true, revision: 2 });
    expect(member(p.project_id, l)).toMatchObject({ changed: false, revision: 2 });
    expect(() => unlinkProjectLedger(db, { project_id: p.project_id, ledger_id: l, expected_revision: 1, actor_id })).toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    expect(() => updateProject(db, { project_id: p.project_id, expected_revision: Infinity, name: "x", actor_id })).toThrowError(expect.objectContaining({ code: "INVALID_REVISION" }));
    db.prepare("UPDATE projects SET revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, c.project_id);
    expect(() => child(p.project_id, c.project_id)).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
    expect(revision(p.project_id)).toBe(2);
    expect(getProject(db, { project_id: p.project_id }).counts.child_projects).toBe(0);
    expect(() => appendProjectNote(db, { project_id: c.project_id, text: "cannot append", actor_id })).toThrowError(expect.objectContaining({ code: "REVISION_EXHAUSTED" }));
    expect(listProjectNotes(db, { project_id: c.project_id }).total).toBe(0);
    expect(unlinkProjectLedger(db, { project_id: p.project_id, ledger_id: l, expected_revision: 2, actor_id })).toMatchObject({ changed: true, revision: 3 });
  });

  it("allows closed ledger relationships without changing archived ledgers or legacy grouping", () => {
    const l = ledger("closed"), live = ledger("ordinary"), p = project("independent-container");
    addBug(db, { ledger_id: live, title: "synthetic bug", location: { path: "fixture.ts", start_line: 1, end_line: 1 },
      code_path: "fixture", invariant: "one", failure: "two", evidence: "synthetic", reproduction: { steps: ["Read fixture."], observed: "two", expected: "one" },
      smallest_safe_fix: "fixture only", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id });
    const list = createList(db, { ledger_id: live, name: "work", actor_id });
    addListItem(db, { list_id: list.list_id, content: "synthetic task", actor_id });
    closeLedger(db, { ledger_id: l });
    const before = db.prepare("SELECT * FROM ledgers WHERE id=?").get(l);
    const bugBefore = db.prepare("SELECT * FROM bugs").all(), tasksBefore = db.prepare("SELECT * FROM list_items").all();
    const summaryBefore = projectSummary(db, { project_key: "legacy-group" });
    const globalBefore = summarizeLedgers(db, {}).counts;
    member(p.project_id, l);
    expect(listProjectLedgers(db, { project_id: p.project_id }).ledgers[0]).toMatchObject({ ledger_id: l, status: "closed", project_key: "legacy_group" });
    expect(db.prepare("SELECT * FROM ledgers WHERE id=?").get(l)).toEqual(before);
    expect(projectSummary(db, { project_key: "legacy-group" })).toEqual(summaryBefore);
    expect(db.prepare("SELECT * FROM bugs").all()).toEqual(bugBefore);
    expect(db.prepare("SELECT * FROM list_items").all()).toEqual(tasksBefore);
    expect(summarizeLedgers(db, {}).counts).toEqual(globalBefore);
  });

  it("paginates discovery, notes and descendant ledgers with stable fingerprints and complete-record budgets", () => {
    const p = project("paged"), q = project("other");
    const first = findProjects(db, { limit: 1 }); expect(first.next_cursor).not.toBeNull();
    expect(findProjects(db, { limit: 1, cursor: first.next_cursor! }).projects[0].project_id).not.toBe(first.projects[0].project_id);
    expect(() => findProjects(db, { name_fragment: "x", cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    updateProject(db, { project_id: q.project_id, expected_revision: 1, name: "changed", actor_id });
    expect(() => findProjects(db, { cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    appendProjectNote(db, { project_id: p.project_id, text: "first", actor_id }); appendProjectNote(db, { project_id: p.project_id, text: "second", actor_id });
    const notes = listProjectNotes(db, { project_id: p.project_id, limit: 1 }); expect(notes.next_cursor).not.toBeNull();
    expect(listProjectNotes(db, { project_id: p.project_id, cursor: notes.next_cursor! }).notes).toHaveLength(1);
    appendProjectNote(db, { project_id: p.project_id, text: "inserted", actor_id });
    expect(() => listProjectNotes(db, { project_id: p.project_id, cursor: notes.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    const a = ledger("a"), b = ledger("b"); member(p.project_id, a); member(p.project_id, b);
    const page = listProjectLedgers(db, { project_id: p.project_id, limit: 1 }); expect(page.next_cursor).not.toBeNull();
    unlinkProjectLedger(db, { project_id: p.project_id, ledger_id: b, expected_revision: revision(p.project_id), actor_id });
    expect(() => listProjectLedgers(db, { project_id: p.project_id, cursor: page.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => listProjectNotes(db, { project_id: p.project_id, max_chars: 1 })).toThrowError(expect.objectContaining({ code: "BUDGET_TOO_SMALL" }));
    expect(() => findProjects(db, { limit: NaN })).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
    expect(() => findProjects(db, { max_chars: Infinity })).toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS" }));
    expect(() => Reflect.apply(findProjects, undefined, [db, { limit: null }])).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
    expect(() => Reflect.apply(findProjects, undefined, [db, { max_chars: null }])).toThrowError(expect.objectContaining({ code: "INVALID_MAX_CHARS" }));
    expect(() => Reflect.apply(createProject, undefined, [db, { project_key: "null-description", name: "name", description: null, actor_id }])).toThrowError(expect.objectContaining({ code: "INVALID_TEXT" }));
    expect(() => findProjects(db, { cursor: "!invalid" })).toThrowError(expect.objectContaining({ code: "INVALID_CURSOR" }));
    expect(findProjects(db, { max_chars: 2_000_000 }).max_chars).toBe(1_048_576);
  });

  it("serializes concurrent opposite child links without admitting a cycle", async () => {
    const a = project("concurrent-a"), b = project("concurrent-b"), ready = join(work, "ready"), go = join(work, "go");
    const dbModule = pathToFileURL(join(process.cwd(), "dist/db.js")).href;
    const projectModule = pathToFileURL(join(process.cwd(), "dist/projects.js")).href;
    const run = (parent_id: string, child_id: string, suffix: string) => new Promise<string>((resolve, reject) => {
      const script = `import {openDb} from ${JSON.stringify(dbModule)};import {linkChildProject} from ${JSON.stringify(projectModule)};
        import {existsSync,writeFileSync} from 'node:fs';const db=openDb(${JSON.stringify(dbPath)});
        writeFileSync(${JSON.stringify(ready)}+${JSON.stringify(suffix)},'ready');
        const timer=setInterval(()=>{if(!existsSync(${JSON.stringify(go)}))return;clearInterval(timer);
        try{linkChildProject(db,{parent_id:${JSON.stringify(parent_id)},child_id:${JSON.stringify(child_id)},expected_revision:1,actor_id:'concurrent'});process.stdout.write('linked');}
        catch(error){process.stdout.write(error.code);}finally{db.close();}},5);
        setTimeout(()=>{clearInterval(timer);if(db.open)db.close();process.exit(2);},5000).unref();`;
      const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = ""; proc.stdout.on("data", chunk => { out += chunk; }); proc.stderr.on("data", chunk => { err += chunk; });
      proc.once("error", reject); proc.once("exit", code => code === 0 ? resolve(out) : reject(new Error(err)));
    });
    const one = run(a.project_id, b.project_id, "1"), two = run(b.project_id, a.project_id, "2");
    const start = Date.now();
    while (true) {
      try { readFileSync(ready + "1"); readFileSync(ready + "2"); break; } catch { /* Child startup is bounded below. */ }
      if (Date.now() - start > 5000) throw new Error("Project workers did not start.");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    writeFileSync(go, "go"); const results = await Promise.all([one, two]);
    expect(results.sort()).toEqual(["REVISION_CONFLICT", "linked"].sort());
    expect((db.prepare("SELECT COUNT(*) AS n FROM project_links").get() as { n: number }).n).toBe(1);
    expect(() => listProjectLedgers(db, { project_id: a.project_id, include_descendants: true })).not.toThrow();
  });
});
