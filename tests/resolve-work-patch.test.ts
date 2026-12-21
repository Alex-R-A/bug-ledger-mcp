import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDb, type Db } from "../src/db.js";
import { gitReadEnvironment } from "../src/git.js";
import { addListItem, addScanTargets, createList } from "../src/ops.js";
import { closeLedgerIntent, correctBug, createLedgerIntent, markDuplicate, reportBug, resolveBug, setBugWork } from "../src/workflow.js";
import { MAX_FIELD_CHARS } from "../src/util.js";

let db: Db;
let directory: string;
let database: string;
let ledgerId: string;
let bugId: string;

function report(verdict: "confirmed" | "partial" | "refuted" | null = "confirmed", ledger_id = ledgerId) {
  return reportBug(db, {
    ledger_id, title: "Incorrect result", location: { path: "app.ts", start_line: 1 },
    code_path: "read result", invariant: "zero", failure: "one", evidence: "read the source",
    reproduction: { steps: ["Read result."], observed: "one", expected: "zero" },
    smallest_safe_fix: "Return zero.", severity: "low", confidence: "high", categories: ["logic_bug"],
    actor_id: "finder", model: "synthetic/resolve-work-patch/1", verdict: verdict ?? undefined,
    ...(verdict === null ? {} : { verdict_rationale: "Traced the result.", counter_evidence: "Checked alternate paths." }),
  }).bug_id;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ledger-resolve-work-"));
  writeFileSync(join(directory, "app.ts"), "export const result = 1;\n");
  database = join(directory, "ledger.db");
  db = openDb(database);
  ledgerId = createLedgerIntent(db, { project_key: "resolve-work", repo_path: directory, name: "temporary fixture" }).ledger_id;
  bugId = report();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function args(expected_revision = 1) {
  return { ledger_id: ledgerId, bug_id: bugId, expected_revision, actor_id: "resolver", resolution: "fixed" as const };
}

function state() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
  return tables.map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).safeIntegers(true).all() }));
}

function bug() {
  return db.prepare("SELECT revision,resolution,commit_hash,resolution_reason,assigned_to,work_state,blocking_reason,resolver_actor,resolved_at FROM bugs WHERE ledger_id=? AND seq=1")
    .get(ledgerId);
}

function history() {
  return db.prepare("SELECT actor,field,old_value,new_value,forced,reason FROM edit_log ORDER BY rowid").all();
}

function events() {
  return db.prepare("SELECT event_type,actor_id,old_resolution,new_resolution FROM bug_events ORDER BY id").all();
}

describe("atomic resolution and advisory work patch", () => {
  it("pins local commits, rejects invalid revisions atomically and permits external provenance", () => {
    const env = { ...gitReadEnvironment(), HOME: directory, XDG_CONFIG_HOME: directory, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...params: string[]) => execFileSync("git", params, { cwd: directory, env, encoding: "utf8" }).trim();
    expect(() => resolveBug(db, { ...args(), commit_hash: "HEAD", verify_commit: true }))
      .toThrowError(expect.objectContaining({ code: "GIT_UNAVAILABLE" }));
    git("init", "-q");
    const initial = state();
    expect(() => resolveBug(db, { ...args(), commit_hash: "HEAD" })).toThrowError(expect.objectContaining({
      code: "INVALID_COMMIT", field: "commit_hash",
      message: expect.stringMatching(/first commit.*omit commit_hash in resolve_bug.*verify_commit=false/),
    }));
    expect(state()).toEqual(initial);
    git("add", "app.ts");
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "-qm", "Fixture");
    const hash = git("rev-parse", "HEAD"), before = state();
    for (const input of ["--help", "00000000", "HEAD~0", git("rev-parse", "HEAD:app.ts")]) {
      expect(() => resolveBug(db, { ...args(), commit_hash: input, work_patch: { assigned_to: "x" } }))
        .toThrowError(expect.objectContaining({ code: "INVALID_COMMIT" }));
    }
    expect(state()).toEqual(before);
    expect(resolveBug(db, { ...args(), commit_hash: "HEAD" }).commit_hash).toBe(hash);
    expect(resolveBug(db, { ...args(), bug_id: report(), commit_hash: hash.slice(0, 9) })).toMatchObject({ commit_hash: hash, revision: 2 });
    expect(resolveBug(db, { ...args(), bug_id: report(), commit_hash: "a,b", verify_commit: false }).commit_hash).toBe("a,b");

    const change = (expected_revision: number, commit_hash: string, verify_commit?: boolean) => correctBug(db, {
      ledger_id: ledgerId, bug_id: bugId, actor_id: "editor", override_reason: "Follow-up fix",
      expected_revision, changes: { commit_hash }, verify_commit,
    });
    const resolved = state();
    for (const invalid of ["HEAD~1", "0".repeat(hash.length)]) {
      expect(() => change(2, invalid)).toThrowError(expect.objectContaining({ code: "INVALID_COMMIT", field: "changes.commit_hash" }));
    }
    expect(state()).toEqual(resolved);
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-qm", "Follow-up");
    change(2, "HEAD");
    expect(bug()).toMatchObject({ revision: 3, commit_hash: git("rev-parse", "HEAD"), resolver_actor: "resolver" });
    change(3, hash.slice(0, 9), true);
    expect(bug()).toMatchObject({ revision: 4, commit_hash: hash });
    change(4, "external", false);
    expect(bug()).toMatchObject({ revision: 5, commit_hash: "external" });
  });

  it("applies canonical work values with the closure in one revision and leaves other records unchanged", () => {
    const unrelatedBug = report();
    setBugWork(db, { ...args(), bug_id: unrelatedBug, assigned_to: "other worker" });
    const list = createList(db, { ledger_id: ledgerId, name: "work", actor_id: "coordinator", assigned_to: "task owner" });
    addListItem(db, { list_id: list.list_id, content: "Unfinished task", actor_id: "coordinator", assigned_to: "task owner" });
    addScanTargets(db, { ledger_id: ledgerId, paths: ["app.ts"], actor_id: "coordinator" });
    const beforeOthers = state().filter(table => !["bugs", "edit_log", "bug_events", "sqlite_sequence"].includes(table.name));
    const beforeOtherBug = db.prepare("SELECT * FROM bugs WHERE ledger_id=? AND seq=2").get(ledgerId);
    expect(resolveBug(db, { ...args(), commit_hash: "fixed-hash", work_patch: {
      assigned_to: " worker ", work_state: " reviewed ", blocking_reason: " requires release ",
    } })).toEqual({ bug_id: bugId, revision: 2, resolution: "fixed", commit_hash: "fixed-hash" });
    expect(bug()).toMatchObject({ revision: 2, resolution: "fixed", commit_hash: "fixed-hash", assigned_to: "worker",
      work_state: "reviewed", blocking_reason: "requires release", resolver_actor: "resolver" });
    expect(history().slice(-5)).toEqual([
      { actor: "resolver", field: "resolution", old_value: "open", new_value: "fixed", forced: 0, reason: null },
      { actor: "resolver", field: "commit_hash", old_value: null, new_value: "fixed-hash", forced: 0, reason: null },
      ...[ ["assigned_to", "worker"], ["work_state", "reviewed"], ["blocking_reason", "requires release"] ].map(([field, new_value]) =>
        ({ actor: "resolver", field, old_value: null, new_value, forced: 0, reason: null })),
    ]);
    expect(events().filter(event => (event as { event_type: string }).event_type === "resolved")).toEqual([
      { event_type: "resolved", actor_id: "resolver", old_resolution: "open", new_resolution: "fixed" },
    ]);
    expect(state().filter(table => !["bugs", "edit_log", "bug_events", "sqlite_sequence"].includes(table.name))).toEqual(beforeOthers);
    expect(db.prepare("SELECT * FROM bugs WHERE ledger_id=? AND seq=2").get(ledgerId)).toEqual(beforeOtherBug);
  });

  it("preserves omitted work fields, clears explicit nulls, and leaves true no-ops untouched", () => {
    setBugWork(db, { ...args(), assigned_to: "worker", work_state: "reviewing", blocking_reason: "needs release" });
    expect(resolveBug(db, args(2))).toEqual({ bug_id: bugId, revision: 3, resolution: "fixed", commit_hash: null });
    expect(bug()).toMatchObject({ assigned_to: "worker", work_state: "reviewing", blocking_reason: "needs release" });
    const closedEvents = events();
    expect(resolveBug(db, { ...args(3), work_patch: { work_state: " reviewed " } })).toMatchObject({ revision: 4 });
    expect(bug()).toMatchObject({ assigned_to: "worker", work_state: "reviewed", blocking_reason: "needs release" });
    expect(events()).toEqual(closedEvents);
    expect(resolveBug(db, { ...args(4), work_patch: { assigned_to: null, work_state: null, blocking_reason: null } })).toMatchObject({ revision: 5 });
    expect(bug()).toMatchObject({ assigned_to: null, work_state: null, blocking_reason: null });
    const beforeNoop = state();
    expect(resolveBug(db, { ...args(5), work_patch: { assigned_to: null, work_state: null, blocking_reason: null } })).toEqual({ bug_id: bugId, revision: 5, resolution: "fixed", commit_hash: null });
    expect(resolveBug(db, args(5))).toEqual({ bug_id: bugId, revision: 5, resolution: "fixed", commit_hash: null });
    expect(state()).toEqual(beforeNoop);
  });

  it("does not select a work state when the patch only assigns a worker", () => {
    resolveBug(db, { ...args(), work_patch: { assigned_to: "worker" } });
    expect(bug()).toMatchObject({ assigned_to: "worker", work_state: null, blocking_reason: null });
  });

  it.each([
    { resolution: "fixed" as const, commit_hash: "fixed-hash" },
    { resolution: "already_fixed" as const, commit_hash: "prior-hash", resolution_reason: "Resolved earlier." },
    { resolution: "wont_fix" as const, resolution_reason: "Intended behavior." },
  ])("keeps the resolve-only output for $resolution", resolution => {
    expect(resolveBug(db, { ...args(), ...resolution })).toEqual({ bug_id: bugId, revision: 2, resolution: resolution.resolution,
      commit_hash: "commit_hash" in resolution ? resolution.commit_hash : null });
    expect(bug()).toMatchObject({ assigned_to: null, work_state: null, blocking_reason: null });
  });

  it.each([
    [null, "INVALID_WORK_PATCH", "work_patch"],
    [[], "INVALID_WORK_PATCH", "work_patch"],
    ["worker", "INVALID_WORK_PATCH", "work_patch"],
    [1, "INVALID_WORK_PATCH", "work_patch"],
    [{}, "EMPTY_CHANGE_SET", "work_patch"],
    [{ assigned_to: undefined }, "EMPTY_CHANGE_SET", "work_patch"],
    [{ unexpected: "worker" }, "INVALID_WORK_PATCH", "work_patch"],
    [{ assigned_to: "worker", unexpected: "ignored" }, "INVALID_WORK_PATCH", "work_patch"],
    [{ assigned_to: " " }, "INVALID_WORK_FIELD", "assigned_to"],
    [{ work_state: 3 }, "INVALID_WORK_FIELD", "work_state"],
    [{ blocking_reason: "x".repeat(MAX_FIELD_CHARS + 1) }, "INVALID_WORK_FIELD", "blocking_reason"],
    [{ blocking_reason: "\uD800" }, "INVALID_TEXT", "blocking_reason"],
  ])("rolls back closure and histories for malformed patch %#", (work_patch, code, field) => {
    const before = state();
    expect(() => resolveBug(db, { ...args(), commit_hash: "must roll back", work_patch } as Parameters<typeof resolveBug>[1]))
      .toThrowError(expect.objectContaining({ code, field }));
    expect(state()).toEqual(before);
  });

  it("rolls back a closure and earlier work field when a later work-history insert fails", () => {
    db.exec("CREATE TEMP TRIGGER reject_work_history BEFORE INSERT ON edit_log WHEN NEW.field='work_state' BEGIN SELECT RAISE(ABORT,'injected work history failure'); END;");
    const before = state();
    expect(() => resolveBug(db, { ...args(), commit_hash: "must roll back", work_patch: { assigned_to: "worker", work_state: "reviewed" } }))
      .toThrow("injected work history failure");
    expect(state()).toEqual(before);
  });

  it("rejects stale CAS without changing resolution, work, revision, or histories", () => {
    setBugWork(db, { ...args(), assigned_to: "current worker" });
    const before = state();
    expect(() => resolveBug(db, { ...args(), work_patch: { assigned_to: "stale worker" } }))
      .toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    expect(state()).toEqual(before);
  });

  it("keeps mutation identity fixed when a direct-call accessor changes the patch shape", () => {
    const otherLedger = createLedgerIntent(db, { project_key: "resolve-work", repo_path: directory, name: "other fixture" }).ledger_id;
    const otherBug = report("confirmed", otherLedger);
    const beforeOther = db.prepare("SELECT * FROM bugs WHERE ledger_id=?").get(otherLedger);
    const work_patch = { get assigned_to(): string {
      Object.assign(work_patch, { ledger_id: otherLedger, bug_id: otherBug, actor_id: "injected actor" });
      return "worker";
    } };
    expect(resolveBug(db, { ...args(), work_patch })).toMatchObject({ revision: 2 });
    expect(bug()).toMatchObject({ revision: 2, assigned_to: "worker", resolver_actor: "resolver" });
    expect(db.prepare("SELECT * FROM bugs WHERE ledger_id=?").get(otherLedger)).toEqual(beforeOther);
    expect(history().filter(row => (row as { field: string }).field === "assigned_to"))
      .toEqual([{ actor: "resolver", field: "assigned_to", old_value: null, new_value: "worker", forced: 0, reason: null }]);
  });

  it.each(["pending", "refuted", "sealed", "duplicate"])("keeps the %s guard with a combined request", guard => {
    if (guard === "pending" || guard === "refuted") {
      // Update the fixture through reporting so the verdict and attribution agree.
      bugId = guard === "pending" ? report(null) : report("refuted");
    } else if (guard === "sealed") {
      resolveBug(db, args());
      closeLedgerIntent(db, { ledger_id: ledgerId });
    } else {
      const canonical = report();
      markDuplicate(db, { ...args(), canonical_bug_ref: { ledger_id: ledgerId, bug_id: canonical }, expected_target_revision: 1 });
    }
    const expected_revision = guard === "sealed" || guard === "duplicate" ? 2 : 1;
    const before = state();
    expect(() => resolveBug(db, { ...args(expected_revision), work_patch: { assigned_to: "must not persist" } }))
      .toThrowError(expect.objectContaining({ code: guard === "sealed" ? "LEDGER_CLOSED" : guard === "duplicate" ? "FORCE_REQUIRED" : "BUG_NOT_VERIFIED" }));
    expect(state()).toEqual(before);
  });

  it.each(["fixed", "already_fixed"] as const)("retains original %s attribution during metadata and work enrichment", resolution => {
    resolveBug(db, { ...args(), resolution });
    const before = bug() as { resolver_actor: string; resolved_at: string };
    const beforeEvents = events();
    expect(resolveBug(db, { ...args(2), actor_id: "metadata editor", resolution, commit_hash: "added later",
      ...(resolution === "already_fixed" ? { resolution_reason: "Found the prior fix." } : {}), work_patch: { assigned_to: "worker" } })).toMatchObject({ revision: 3 });
    expect(bug()).toMatchObject({ resolver_actor: before.resolver_actor, resolved_at: before.resolved_at, assigned_to: "worker" });
    expect(events()).toEqual(beforeEvents);
    expect(history().filter(row => ["resolver_actor", "resolved_at"].includes((row as { field: string }).field))).toEqual([]);
    const beforeRejectedHash = state();
    expect(() => resolveBug(db, { ...args(3), resolution, commit_hash: "replacement", work_patch: { assigned_to: "must not persist" } }))
      .toThrowError(expect.objectContaining({ code: "FORCE_REQUIRED" }));
    expect(state()).toEqual(beforeRejectedHash);
  });

  it.each([
    { resolution: "wont_fix", resolution_reason: " ", code: "LEDGER_ERROR" },
    { resolution: "wont_fix", resolution_reason: "Intended.", commit_hash: "invalid", code: "INVALID_RESOLUTION_METADATA" },
    { resolution: "fixed", resolution_reason: "invalid", code: "INVALID_RESOLUTION_METADATA" },
  ])("preserves reason and hash checks for $resolution", ({ code, ...resolution }) => {
    const before = state();
    expect(() => resolveBug(db, { ...args(), ...resolution, work_patch: { work_state: "must not persist" } } as Parameters<typeof resolveBug>[1]))
      .toThrowError(expect.objectContaining({ code }));
    expect(state()).toEqual(before);
  });
});

interface Outcome { ok: boolean; result?: { revision: number }; error?: { code: string } }

function competingMutation(actor: string) {
  const source = `
    const { openDb } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "dist/db.js")).href)});
    const { resolveBug } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "dist/workflow.js")).href)});
    const db = openDb(${JSON.stringify(database)});
    const revision = db.prepare("SELECT revision FROM bugs WHERE ledger_id=? AND seq=1").get(${JSON.stringify(ledgerId)}).revision;
    process.stdout.write("READY " + revision + "\\n");
    await new Promise(resolve => process.stdin.once("data", resolve));
    let outcome;
    try { outcome = { ok: true, result: resolveBug(db, ${JSON.stringify({ ...args(), actor_id: actor, commit_hash: actor, work_patch: { assigned_to: actor, work_state: actor } })}) }; }
    catch (error) { outcome = { ok: false, error: { code: error.code } }; }
    db.close();
    process.stdout.write("RESULT " + JSON.stringify(outcome) + "\\n");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  let signalReady: (revision: number) => void = () => {};
  const ready = new Promise<number>(resolve => { signalReady = resolve; });
  const outcome = new Promise<Outcome>((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Competing mutation timed out.")); }, 10000);
    child.stdout.on("data", (data: Buffer) => {
      output += data.toString();
      const line = output.split("\n").find(value => value.startsWith("READY "));
      if (line) signalReady(Number(line.slice(6)));
    });
    child.stderr.on("data", (data: Buffer) => { errors += data.toString(); });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", code => {
      clearTimeout(timeout);
      const result = output.split("\n").find(value => value.startsWith("RESULT "));
      if (code !== 0 || !result) reject(new Error(`Competing mutation exited ${code}: ${errors}`));
      else resolve(JSON.parse(result.slice(7)) as Outcome);
    });
  });
  return { ready: Promise.race([ready, outcome.then(() => { throw new Error("Mutation exited before release."); })]), outcome,
    release: () => { child.stdin.end("GO\n"); }, stop: () => { child.kill(); } };
}

it("admits one complete resolution/work winner across competing connections", async () => {
  const writers = [competingMutation("writer-a"), competingMutation("writer-b")];
  try {
    expect(await Promise.all(writers.map(writer => writer.ready))).toEqual([1, 1]);
    writers.forEach(writer => writer.release());
    const outcomes = await Promise.all(writers.map(writer => writer.outcome));
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter(outcome => !outcome.ok)).toEqual([{ ok: false, error: { code: "REVISION_CONFLICT" } }]);
    const winner = outcomes[0].ok ? "writer-a" : "writer-b";
    expect(bug()).toMatchObject({ revision: 2, resolution: "fixed", commit_hash: winner, assigned_to: winner, work_state: winner, resolver_actor: winner });
    expect(history()).toHaveLength(4);
    expect(history().every(row => (row as { actor: string }).actor === winner)).toBe(true);
    expect(events()).toEqual([
      { event_type: "filed", actor_id: "finder", old_resolution: null, new_resolution: "open" },
      { event_type: "resolved", actor_id: winner, old_resolution: "open", new_resolution: "fixed" },
    ]);
  } finally { writers.forEach(writer => writer.stop()); }
}, 15000);
