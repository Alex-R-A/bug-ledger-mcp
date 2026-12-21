import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../src/db.js";
import { addAttachment, addBug, addListItem, createLedger, createList, listAttachments, readAttachment, readListItemField, removeListItem } from "../src/ops.js";
import { searchAttachments } from "../src/discovery.js";
import { normalizeAttachmentMetadata, type AttachmentMetadataInput } from "../src/attachment-metadata.js";

let db: Db, work: string, ledger: string, other: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-attachment-metadata-"));
  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "app.ts"), "fixture\n");
  db = openDb(join(work, "synthetic.db"));
  ledger = createLedger(db, { project_key: "metadata", repo_path: project, name: "first", bug_prefix: "META" }).ledger_id;
  other = createLedger(db, { project_key: "metadata", repo_path: project, name: "second" }).ledger_id;
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(work, { recursive: true, force: true }); });

function attach(metadata?: AttachmentMetadataInput, extra: Partial<Parameters<typeof addAttachment>[1]> = {}) {
  return addAttachment(db, { ledger_id: ledger, name: "proof", content: "private evidence", actor_id: "fixture", ...(metadata === undefined ? {} : { metadata }), ...extra });
}
function item(ledger_id = ledger) {
  const list = createList(db, { ledger_id, name: "tasks", actor_id: "fixture" });
  return addListItem(db, { list_id: list.list_id, content: "private task", data: { private: "not projected" }, actor_id: "fixture" });
}
const reference = (record_id: string, ledger_id = ledger) => ({ ledger_id, kind: "item" as const, record_id });
const invalidMetadata = expect.objectContaining({ code: "INVALID_ATTACHMENT_METADATA" });

describe("bounded producer attachment metadata", () => {
  it("keeps NULL metadata absent and returns valid producer declarations on every read surface", () => {
    const legacy = attach();
    expect(legacy).not.toHaveProperty("metadata");
    expect(db.prepare("SELECT metadata_json FROM attachments WHERE id=?").get(legacy.attachment_id)).toEqual({ metadata_json: null });
    expect(listAttachments(db, { ledger_id: ledger }).attachments[0]).not.toHaveProperty("metadata");
    expect(readAttachment(db, { attachment_id: legacy.attachment_id })).not.toHaveProperty("metadata");
    expect(searchAttachments(db, { ledger_ids: [ledger], hash: legacy.hash }).attachments[0]).not.toHaveProperty("metadata");
    const declared = { role: "reproducer", language: "typescript", compatibility: "node-22", context: { ledger_id: ledger, kind: "ledger" as const } };
    const added = attach(declared);
    const expected = { ...declared, context: { ...declared.context, record_id: ledger } };
    expect(added.metadata).toEqual(expected);
    expect(listAttachments(db, { ledger_id: ledger }).attachments.find(row => row.attachment_id === added.attachment_id)?.metadata).toEqual(expected);
    expect(readAttachment(db, { attachment_id: added.attachment_id }).metadata).toEqual(expected);
    expect(searchAttachments(db, { ledger_ids: [ledger], role: "reproducer" }).attachments[0].metadata).toEqual(expected);
    expect(added).not.toHaveProperty("metadata_json");
  });

  it("retains exact qualified references and distinguishes declared raw and typed-field hash domains", () => {
    const source = attach(), task = item();
    const hash = "A".repeat(64);
    const metadata: AttachmentMetadataInput = {
      entry_ref: { ledger_id: ledger, kind: "attachment", record_id: source.attachment_id, hash: source.hash.toUpperCase(), hash_kind: "attachment_content" },
      input_refs: [
        { ...reference(task.item_id), field_path: ["data", "", "__proto__"], hash, hash_kind: "item_field" },
      ],
    };
    const prepare = vi.spyOn(db, "prepare");
    const result = attach(metadata);
    expect(result.metadata).toEqual({ ...metadata, entry_ref: { ...metadata.entry_ref, hash: source.hash },
      input_refs: metadata.input_refs!.map(ref => ({ ...ref, hash: hash.toLowerCase() })) });
    const sql = prepare.mock.calls.map(([value]) => value).filter(value => /SELECT[\s\S]*FROM (?:attachments|list_items)/i.test(value)).join("\n");
    expect(sql).not.toMatch(/SELECT\s+(?:\*|content\b|i\.\*|i\.data_json)/i);
    expect(result.metadata!.input_refs![0].hash).not.toBe(createHash("sha256").update(JSON.stringify("not projected")).digest("hex"));
  });

  it("accepts removed-item references only with retained membership and rejects missing or wrong-ledger records", () => {
    const removed = item(), foreign = item(other), attachment = attach(undefined, { ledger_id: other });
    removeListItem(db, { item_id: removed.item_id, actor_id: "fixture" });
    expect(attach({ entry_ref: reference(removed.item_id) }).metadata?.entry_ref?.record_id).toBe(removed.item_id);
    for (const ref of [reference("I-missing"), { ledger_id: ledger, kind: "attachment" as const, record_id: "A-missing" }]) {
      expect(() => attach({ entry_ref: ref })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_REFERENCE_NOT_FOUND", field: "metadata.entry_ref" }));
    }
    for (const ref of [reference(foreign.item_id), { ledger_id: ledger, kind: "attachment" as const, record_id: attachment.attachment_id }]) {
      expect(() => attach({ input_refs: [ref] })).toThrowError(expect.objectContaining({ code: "ATTACHMENT_REFERENCE_MISMATCH", field: "metadata.input_refs[0]" }));
    }
  });

  it.each(["", " \t", "  exact legacy item  "])("preserves live and removed item reference %j on every metadata read", record_id => {
    const task = item();
    db.prepare("UPDATE list_items SET id=? WHERE id=?").run(record_id, task.item_id);
    const context = { ledger_id: ledger, kind: "item" as const, record_id };
    const metadata = { entry_ref: reference(record_id), input_refs: [reference(record_id)], context };
    const saved = attach(metadata, { item_id: record_id, expected_context: context, request_id: "legacy-owner" });
    expect(saved).toMatchObject({ subject_id: record_id, metadata });
    expect(attach(metadata, { item_id: record_id, expected_context: context, request_id: "legacy-owner" })).toEqual(saved);
    expect(readAttachment(db, { attachment_id: saved.attachment_id }).metadata).toEqual(metadata);
    expect(listAttachments(db, { ledger_id: ledger, item_id: record_id }).attachments[0].metadata).toEqual(metadata);
    expect(searchAttachments(db, { ledger_ids: [ledger], hash: saved.hash }).attachments[0].metadata).toEqual(metadata);
    const before = db.prepare("SELECT COUNT(*) FROM attachments").pluck().get();
    expect(() => attach({ entry_ref: reference(record_id, other) }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_REFERENCE_MISMATCH" }));
    expect(() => attach(metadata, { item_id: record_id, expected_context: { ...context, ledger_id: other } }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_CONTEXT_MISMATCH" }));
    expect(() => attach({ ...metadata, context: { ...context, ledger_id: other } }, { item_id: record_id }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_CONTEXT_MISMATCH" }));
    expect(db.prepare("SELECT COUNT(*) FROM attachments").pluck().get()).toBe(before);
    removeListItem(db, { item_id: record_id, actor_id: "fixture" });
    expect(readAttachment(db, { attachment_id: saved.attachment_id }).metadata).toEqual(metadata);
    expect(listAttachments(db, { ledger_id: ledger, item_id: record_id }).attachments[0].metadata).toEqual(metadata);
    const retained = { entry_ref: reference(record_id), input_refs: [reference(record_id)] };
    const retainedAttachment = attach(retained);
    expect(retainedAttachment.metadata).toEqual(retained);
    expect(searchAttachments(db, { ledger_ids: [ledger], query: "proof" }).attachments)
      .toEqual(expect.arrayContaining([expect.objectContaining({ attachment_id: retainedAttachment.attachment_id, metadata: retained })]));
    expect(() => attach({ entry_ref: reference(record_id, other) }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_REFERENCE_NOT_FOUND" }));
  });

  it.each(["\uD800", "\uDC00", "", "__proto__"])("retains the exact supported JSON field key %j in producer metadata", key => {
    const list = createList(db, { ledger_id: ledger, name: "keyed fields", actor_id: "fixture" });
    const task = addListItem(db, { list_id: list.list_id, content: "field source", data: { [key]: "data-value" }, actor_id: "fixture" });
    const field_path = ["data", key], field = readListItemField(db, { item_id: task.item_id, field_path });
    expect(field.value).toBe("data-value");
    const ref = { ...reference(task.item_id), field_path, hash: field.hash, hash_kind: "item_field" as const };
    const metadata = { entry_ref: ref, input_refs: [ref] };
    const saved = attach(metadata, { request_id: "json-key" });
    expect(saved.metadata).toEqual(metadata);
    expect(attach(metadata, { request_id: "json-key" })).toEqual(saved);
    expect(readAttachment(db, { attachment_id: saved.attachment_id }).metadata).toEqual(metadata);
    expect(listAttachments(db, { ledger_id: ledger }).attachments[0].metadata).toEqual(metadata);
    expect(searchAttachments(db, { ledger_ids: [ledger], hash: saved.hash }).attachments[0].metadata).toEqual(metadata);
    const raw = db.prepare("SELECT metadata_json FROM attachments WHERE id=?").pluck().get(saved.attachment_id) as string;
    expect(JSON.parse(raw)).toEqual(metadata);
    if (/^[\uD800-\uDFFF]$/.test(key)) expect(raw).toContain(JSON.stringify(key).slice(1, -1));
  });

  it.each([undefined, null, 1, "x".repeat(257), "\uD800"])("keeps item reference type, requiredness and text bounds for %j", record_id => {
    const ref = { ledger_id: ledger, kind: "item" as const, record_id };
    for (const metadata of [{ entry_ref: ref }, { input_refs: [ref] }, { context: ref }]) {
      expect(() => normalizeAttachmentMetadata(metadata)).toThrow();
    }
  });

  it.each(["", " \t"])("keeps non-item identities nonblank for %j", record_id => {
    for (const metadata of [
      { entry_ref: { ledger_id: ledger, kind: "attachment", record_id } },
      { context: { ledger_id: ledger, kind: "bug", record_id } },
      { context: { ledger_id: ledger, kind: "ledger", record_id } },
      { entry_ref: { ledger_id: record_id, kind: "item", record_id: "item" } },
    ]) expect(() => normalizeAttachmentMetadata(metadata)).toThrow();
  });

  it.each([
    { unknown: "body" }, { role: " " }, { language: "x".repeat(129) }, { role: "\uD800" }, { context: { ledger_id: "x", kind: "ledger", extra: 1 } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", program: "body" } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", field_path: Array(17).fill("x") } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", field_path: [null] } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", field_path: ["x".repeat(257)] } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", hash: "a".repeat(64) } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", hash: "a".repeat(64), hash_kind: "attachment_content" } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", hash: "a".repeat(64), hash_kind: "item_field" } },
    { entry_ref: { ledger_id: "L", kind: "item", record_id: "I", field_path: ["data", "file"], hash: "a".repeat(64), hash_kind: "file" } },
  ])("rejects invalid metadata before insertion: %j", metadata => {
    expect(() => attach(metadata as AttachmentMetadataInput)).toThrowError(expect.objectContaining({ code: expect.stringMatching(/INVALID_ATTACHMENT_METADATA|INVALID_TEXT/) }));
    expect(db.prepare("SELECT COUNT(*) FROM attachments").pluck().get()).toBe(0);
  });

  it("enforces the aggregate UTF-16 budget and combined reference count at their boundaries", () => {
    const task = item();
    const metadata: AttachmentMetadataInput = { role: "\u{1F600}".repeat(64), entry_ref: { ...reference(task.item_id), field_path: Array(16).fill("x".repeat(180)) } };
    let remaining = 4000 - JSON.stringify(metadata).length;
    for (let index = 0; index < metadata.entry_ref!.field_path!.length && remaining > 0; index++) {
      const increase = Math.min(76, remaining);
      metadata.entry_ref!.field_path![index] += "x".repeat(increase);
      remaining -= increase;
    }
    expect(JSON.stringify(metadata).length).toBe(4000);
    expect(attach(metadata).metadata).toEqual(metadata);
    metadata.entry_ref!.field_path![15] += "x";
    expect(() => attach(metadata)).toThrowError(invalidMetadata);
    expect(normalizeAttachmentMetadata({ input_refs: Array.from({ length: 32 }, () => ({ ledger_id: "L", kind: "item", record_id: "I" })) }).input_refs).toHaveLength(32);
    expect(() => normalizeAttachmentMetadata({ entry_ref: { ledger_id: "L", kind: "item", record_id: "I" }, input_refs: Array.from({ length: 32 }, () => ({ ledger_id: "L", kind: "item", record_id: "I" })) })).toThrowError(invalidMetadata);
  });

  it("reports corrupt stored metadata instead of exposing unbounded or untyped producer claims", () => {
    const saved = attach({ role: "reproducer" });
    db.prepare("UPDATE attachments SET metadata_json=? WHERE id=?").run('{"body":"private"}', saved.attachment_id);
    for (const read of [() => listAttachments(db, { ledger_id: ledger }), () => readAttachment(db, { attachment_id: saved.attachment_id }),
      () => searchAttachments(db, { ledger_ids: [ledger], query: "proof" })]) {
      expect(read).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "metadata" }));
    }
  });
});

describe("attachment provenance context", () => {
  it.each(["expected_context", "metadata"] as const)("rejects valid unintended destination through %s without writing", field => {
    const expected_context = { ledger_id: other, kind: "ledger" as const };
    const request = field === "metadata" ? { metadata: { context: expected_context } } : { expected_context };
    expect(() => attach(undefined, request)).toThrowError(expect.objectContaining({ code: "ATTACHMENT_CONTEXT_MISMATCH",
      field: field === "metadata" ? "metadata.context" : "expected_context", extra: {
        expected_context: { ...expected_context, record_id: other }, destination_context: { ledger_id: ledger, kind: "ledger", record_id: ledger },
      } }));
    expect(db.prepare("SELECT COUNT(*) FROM attachments").pluck().get()).toBe(0);
  });

  it("compares both declarations with qualified public bug ownership and preserves owner errors", () => {
    const bug = addBug(db, { ledger_id: ledger, title: "fixture", location: { path: "app.ts", start_line: 1 }, code_path: "fixture", invariant: "valid", failure: "invalid", evidence: "fixture",
      reproduction: { steps: ["inspect"], observed: "invalid", expected: "valid" }, smallest_safe_fix: "validate", severity: "low", confidence: "high", categories: ["logic_bug"], actor_id: "fixture" });
    const context = { ledger_id: ledger, kind: "bug" as const, record_id: bug.bug_id };
    expect(attach({ context }, { bug_id: bug.bug_id, expected_context: context })).toMatchObject({ subject_id: bug.bug_id, metadata: { context } });
    expect(() => attach({ context: { ledger_id: ledger, kind: "ledger" } }, { bug_id: bug.bug_id, expected_context: context }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_CONTEXT_MISMATCH", field: "metadata.context" }));
    expect(() => attach(undefined, { item_id: item(other).item_id, expected_context: context }))
      .toThrowError(expect.objectContaining({ code: "ATTACHMENT_OWNER_MISMATCH" }));
    expect(() => attach(undefined, { item_id: "I-missing", expected_context: context }))
      .toThrowError(expect.objectContaining({ code: "ITEM_NOT_FOUND" }));
    expect(db.prepare("SELECT COUNT(*) FROM attachments").pluck().get()).toBe(1);
  });
});

describe("metadata-only attachment discovery", () => {
  it("browses across owners and filters by exact creator and inclusive creation instant", () => {
    const old = attach(undefined, { actor_id: "Reviewer" });
    const recent = attach(undefined, { actor_id: "Reviewer", item_id: item().item_id });
    const otherCase = attach(undefined, { actor_id: "reviewer" });
    attach(undefined, { ledger_id: other, actor_id: "Reviewer" });
    const date = db.prepare("UPDATE attachments SET created_at=? WHERE id=?");
    date.run("2026-01-01T09:59:59.999Z", old.attachment_id);
    for (const row of [recent, otherCase]) date.run("2026-01-01T11:00:00+01:00", row.attachment_id);
    const selected = { ledger_ids: [ledger] }, browse = { ...selected, browse: true, limit: 1 };
    const first = searchAttachments(db, browse);
    expect(first.total).toBe(3);
    const second = searchAttachments(db, { ...browse, cursor: first.next_cursor! });
    expect(second.attachments[0].attachment_id).not.toBe(first.attachments[0].attachment_id);
    const filters = { created_since: "2026-01-01T10:00:00Z", created_by: "Reviewer" };
    expect(searchAttachments(db, { ...selected, ...filters }).attachments.map(row => row.attachment_id)).toEqual([recent.attachment_id]);
    expect(() => searchAttachments(db, { ...browse, ...filters, cursor: first.next_cursor! }))
      .toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    expect(() => searchAttachments(db, selected)).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchAttachments(db, { ...browse, created_by: " " })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchAttachments(db, { ...browse, created_since: "today" })).toThrowError(expect.objectContaining({ code: "INVALID_TIMESTAMP" }));
  });

  it("combines exact hash, role, language, name, ledger and owner filters without hydrating content", () => {
    const task = item();
    const found = attach({ role: "reproducer", language: "typescript" }, { item_id: task.item_id, name: "Proof target" });
    attach({ role: "Reproducer", language: "typescript" }, { item_id: task.item_id, name: "proof other case" });
    attach({ role: "reproducer", language: "javascript" });
    attach({ role: "reproducer", language: "typescript" }, { ledger_id: other });
    attach({ role: "reproducer", language: "typescript" }, { content: "different" });
    const prepare = vi.spyOn(db, "prepare");
    const args = { ledger_ids: [ledger], hash: found.hash.toUpperCase(), role: "reproducer", language: "typescript" };
    expect(searchAttachments(db, args).attachments.map(row => row.attachment_id)).toEqual([found.attachment_id]);
    expect(searchAttachments(db, { ...args, query: "PROOF target", owner: { ledger_id: ledger, kind: "item", record_id: task.item_id } }).total).toBe(1);
    expect(searchAttachments(db, { ...args, query: "private evidence" }).total).toBe(0);
    expect(searchAttachments(db, { ...args, owner: { ledger_id: ledger, kind: "ledger" } }).total).toBe(0);
    expect(searchAttachments(db, { ledger_ids: [ledger], role: "__proto__" }).total).toBe(0);
    const sql = prepare.mock.calls.map(([value]) => value).join("\n");
    expect(sql).not.toMatch(/\ba\.content\b|SELECT\s+\*|JOIN list_items/i);
    expect(sql).toContain("a.content_hash=?");
    expect(sql).toContain("ledger_text_contains(a.name,?)");
    expect(() => searchAttachments(db, { ledger_ids: [ledger], language: "typescript" })).toThrowError(expect.objectContaining({ code: "INVALID_FILTER" }));
    expect(() => searchAttachments(db, { ledger_ids: [ledger], hash: "g".repeat(64) })).toThrowError(expect.objectContaining({ code: "INVALID_HASH" }));
  });

  it("reports invalid stored names even if the SQL name matcher would exclude them", () => {
    const evidence = attach();
    db.prepare("UPDATE attachments SET name=? WHERE id=?").run(Buffer.from([255]), evidence.attachment_id);
    expect(() => searchAttachments(db, { ledger_ids: [ledger], query: "unrelated" }))
      .toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: "name" }));
    expect(searchAttachments(db, { ledger_ids: [other], query: "unrelated" }).total).toBe(0);
  });

  it("binds normalized filters and raw metadata changes to cursors for both search and owner lists", () => {
    for (let index = 0; index < 3; index++) attach({ role: "reproducer", language: "typescript" });
    const args = { ledger_ids: [ledger], role: "reproducer", language: "typescript", limit: 1 };
    const first = searchAttachments(db, args);
    const listed = listAttachments(db, { ledger_id: ledger, limit: 1 });
    expect(searchAttachments(db, { ...args, hash: first.attachments[0].hash.toUpperCase() }).total).toBe(3);
    const withHash = searchAttachments(db, { ...args, hash: first.attachments[0].hash.toUpperCase() });
    expect(searchAttachments(db, { ...args, hash: first.attachments[0].hash, cursor: withHash.next_cursor! }).returned).toBe(1);
    for (const filters of [{ role: "Reproducer" }, { language: "javascript" }, { query: "proof" }, { hash: first.attachments[0].hash }]) {
      expect(() => searchAttachments(db, { ...args, ...filters, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_MISMATCH" }));
    }
    db.prepare("UPDATE attachments SET metadata_json=? WHERE id=?").run(JSON.stringify({ role: "reproducer", language: "typescript", compatibility: "changed" }), first.attachments[0].attachment_id);
    expect(() => searchAttachments(db, { ...args, cursor: first.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
    expect(() => listAttachments(db, { ledger_id: ledger, cursor: listed.next_cursor! })).toThrowError(expect.objectContaining({ code: "CURSOR_STALE" }));
  });

  it("charges producer metadata against UTF-8 response budgets and preserves usable stubs", () => {
    for (let index = 0; index < 3; index++) attach({ role: "\u{1F600}".repeat(64), language: "x".repeat(128), compatibility: "y".repeat(128) });
    const args = { ledger_ids: [ledger], role: "\u{1F600}".repeat(64), max_bytes: 1300 };
    let result = searchAttachments(db, args), returned = result.returned;
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(1300);
    expect(result.attachments[0]).toMatchObject({ attachment_id: expect.any(String), hash: expect.any(String) });
    while (result.next_cursor) {
      result = searchAttachments(db, { ...args, cursor: result.next_cursor });
      expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(1300);
      returned += result.returned;
    }
    expect(returned).toBe(3);
  });
});
