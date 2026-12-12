import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { addAttachmentFromFile, resolveAttachmentDirectory } from "../src/attachment-files.js";
import { openDb, type Db } from "../src/db.js";
import { createLedger, listAttachments, readAttachment } from "../src/ops.js";
import { LedgerError } from "../src/util.js";
import { executeWriteWithReceipt, lookupWriteReceipt, prepareWriteRequest } from "../src/write-receipts.js";

type AttachmentDirectory = Exclude<ReturnType<typeof resolveAttachmentDirectory>, LedgerError>;
let work: string, evidence: string, db: Db, ledger: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-evidence-"))); evidence = join(work, "evidence"); mkdirSync(join(evidence, "logs"), { recursive: true });
  db = openDb(join(work, "l.db")); ledger = createLedger(db, { project_key: "p", repo_path: work, name: "n" }).ledger_id;
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); db.close(); rmSync(work, { recursive: true, force: true }); });
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const failure = (code: string, field?: string) => expect.objectContaining({ code, ...(field === undefined ? {} : { field }) }) as LedgerError;

describe("uploading an evidence file", () => {
  let request = 0;
  const put = (path: string, content: string | Buffer = "text") => { writeFileSync(join(evidence, path), content); return { path, expected_sha256: sha(content) }; };
  const upload = (args: object, directory: AttachmentDirectory | LedgerError = resolveAttachmentDirectory(evidence)) =>
    addAttachmentFromFile(db, directory, { ledger_id: ledger, name: "log", actor_id: "a", request_id: `r${++request}`, path: "x", expected_sha256: "0".repeat(64), ...args });
  const refuses = (args: object, code: string, field?: string, directory?: AttachmentDirectory | LedgerError) => {
    expect(() => upload(args, directory)).toThrowError(failure(code, field)); expect(listAttachments(db, { ledger_id: ledger }).total).toBe(0);
  };

  it("stores the exact text, including a byte-order mark, an empty file and a nested path", () => {
    for (const [path, content] of [["bom.txt", "﻿héllo\r\n"], ["empty.txt", ""], ["logs/run.txt", "deep"]]) {
      const saved = upload({ ...put(path, content), expected_bytes: Buffer.byteLength(content) });
      expect(readAttachment(db, { attachment_id: saved.attachment_id }).value).toBe(content); expect(saved.byte_length).toBe(Buffer.byteLength(content));
    }
    const file = put("upper.txt"); expect(upload({ ...file, expected_sha256: file.expected_sha256.toUpperCase() }).hash).toBe(file.expected_sha256);
  });

  it("refuses paths that are absolute, climb out or are not plain names", () => {
    const { expected_sha256 } = put("ok.txt"); writeFileSync(join(work, "secret.txt"), "text");
    for (const path of ["", " ", "../secret.txt", "logs/../ok.txt", "./ok.txt", "logs//x", "/etc/hosts", join(evidence, "ok.txt"), "ok.txt/", "a\0b", relative(evidence, work)]) refuses({ path, expected_sha256 }, "INVALID_ATTACHMENT_PATH", "path");
    refuses({ path: "x\ud800", expected_sha256 }, "INVALID_TEXT", "path");
  });

  it("refuses links, folders and missing files, so no file outside the folder can be read", () => {
    const { expected_sha256 } = put("ok.txt"); writeFileSync(join(work, "secret.txt"), "text");
    symlinkSync(join(work, "secret.txt"), join(evidence, "link.txt")); symlinkSync(work, join(evidence, "out")); linkSync(join(work, "secret.txt"), join(evidence, "hard.txt"));
    for (const path of ["link.txt", "out/secret.txt", "hard.txt", "logs", "missing.txt", "ok.txt/deeper"]) refuses({ path, expected_sha256 }, "ATTACHMENT_FILE_UNAVAILABLE", "path");
  });

  it("refuses a file that does not match its stated hash or size, and one that is not UTF-8", () => {
    const file = put("ok.txt", "12345");
    for (const expected_sha256 of ["", "abc", `${"0".repeat(63)}g`, "0".repeat(65)]) refuses({ ...file, expected_sha256 }, "INVALID_ATTACHMENT_HASH", "expected_sha256");
    refuses({ ...file, expected_sha256: sha("other") }, "ATTACHMENT_HASH_MISMATCH", "expected_sha256");
    refuses({ ...file, expected_bytes: 4 }, "ATTACHMENT_SIZE_MISMATCH", "expected_bytes"); refuses(put("bin", Buffer.from([0xff, 0xfe, 0x41])), "INVALID_ATTACHMENT_CONTENT", "path");
    refuses({ ...file, request_id: undefined }, "INVALID_TEXT", "request_id");
  });

  it("accepts a file of exactly 16 MiB and refuses one byte more without reading it", () => {
    const limit = 16 * 1024 * 1024, full = "x".repeat(limit);
    writeFileSync(join(evidence, "big.txt"), ""); truncateSync(join(evidence, "big.txt"), limit + 1); refuses({ path: "big.txt" }, "ATTACHMENT_TOO_LARGE", "path");
    expect(upload(put("full.txt", full)).byte_length).toBe(limit);
  });

  it("notices a file that grows or is cut short while it is read", () => {
    const original = fs.readSync;
    for (const change of [(path: string) => fs.appendFileSync(path, "more"), (path: string) => truncateSync(path, 0)]) {
      const file = put("moving.txt", "some evidence text"); let fired = false;
      vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => { if (!fired) { fired = true; change(join(evidence, file.path)); } return Reflect.apply(original, fs, args) as number; }) as typeof fs.readSync); syncBuiltinESMExports();
      refuses(file, "ATTACHMENT_FILE_CHANGED", "path"); expect(fired).toBe(true); vi.restoreAllMocks(); syncBuiltinESMExports();
    }
  });

  it("explains a missing, relative or non-folder upload directory and one replaced while running", () => {
    for (const configured of ["evidence", join(work, "none"), join(work, "l.db")]) {
      const directory = resolveAttachmentDirectory(configured); expect(directory).toBeInstanceOf(LedgerError); refuses(put("ok.txt"), "ATTACHMENT_DIRECTORY_UNAVAILABLE", undefined, directory);
    }
    const before = resolveAttachmentDirectory(evidence); renameSync(evidence, join(work, "old")); mkdirSync(evidence); refuses(put("ok.txt"), "ATTACHMENT_FILE_UNAVAILABLE", "path", before);
  });
});

// A saved reply is returned to a retry as the truth about a finished write, so
// damage to it must be reported, with the field named, and never passed on.
describe("a damaged saved reply", () => {
  type Operation = Parameters<typeof prepareWriteRequest>[0]["operation"];
  const at = "2026-01-02T03:04:05.000Z", note = `N-${"a".repeat(32)}`;
  const place = (patch = {}) => ({ path: "a.ts", start_line: 1, end_line: 2, primary: true, truncated: false, ...patch });
  const hint = (patch = {}) => ({ bug_id: "B-002", title: "t", verdict: "pending", resolution: "open", ...patch });
  const end = (patch = {}) => ({ kind: "bug", ledger_id: "L", record_id: "B-001", title: null, available: true, ...patch });
  const report = { ledger_id: "SELF", bug_id: "B-001", revision: 1, status: "pending", self_verified: false, locations: [place()], existing_bugs_on_same_file: [hint()], existing_bugs_on_same_file_total: 1 };
  const attachment = { ledger_id: "SELF", attachment_id: "A-1", name: "n", created_by: "a", subject_kind: "ledger", subject_id: "SELF", char_length: 2, byte_length: 3, hash: "0".repeat(64), created_at: at };
  const link = { link_id: "K", relation: "related", left: end(), right: end({ kind: "item", record_id: "" }), actor_id: "a", created_at: at, created: true };
  const reference = { reference_id: "R", source: { ledger_id: "L", bug_id: "B-001", title: "" }, target: { ledger_id: "L", bug_id: "B-ABC-002", title: "t" }, actor_id: "a", created_at: at, created: false };
  const cases: [Operation, Record<string, unknown>, [object, string][]][] = [
    ["mark_files_done", { marked_done: 1, already_done: 0, remaining: 0, not_tracked: ["x"] }, [[{ marked_done: -1 }, "marked_done"], [{ already_done: 1.5 }, "already_done"], [{ remaining: null }, "remaining"], [{ not_tracked: "x" }, "not_tracked"], [{ not_tracked: [1] }, "not_tracked"]]],
    ["reset_files", { reset: 0, remaining: 4 }, [[{ reset: "0" }, "reset"], [{ remaining: -1 }, "remaining"]]],
    ["close_ledger", { ledger_id: "SELF", status: "closed" }, [[{ status: "open" }, "status"], [{ ledger_id: "L-x" }, "ledger_id"], [{ note: 1 }, "note"]]],
    ["reopen_ledger", { ledger_id: "SELF", status: "open", note: "" }, [[{ status: "closed" }, "status"]]],
    ["append_bug_note", { bug_id: "B-001", noted: true, ledger_id: "SELF", note_id: note }, [[{ bug_id: "B-1" }, "bug_id"], [{ bug_id: "x" }, "bug_id"], [{ noted: false }, "noted"], [{ ledger_id: "L-x" }, "ledger_id"], [{ note_id: "BN-1" }, "note_id"]]],
    ["append_ledger_note", { ledger_id: "SELF", note_id: "N", actor_id: "a", text: "t", created_at: at }, [[{ text: " " }, "text"], [{ actor_id: "b" }, "actor_id"], [{ created_at: "soon" }, "created_at"], [{ note_id: null }, "note_id"]]],
    ["add_related_link", link, [[{ relation: "blocks" }, "relation"], [{ left: null }, "left"], [{ right: [] }, "right"], [{ left: end({ kind: "file" }) }, "left.kind"], [{ left: end({ ledger_id: "" }) }, "left.ledger_id"], [{ right: end({ record_id: 1 }) }, "right.record_id"], [{ right: end({ title: 1 }) }, "right.title"], [{ left: end({ available: 1 }) }, "left.available"], [{ created: 1 }, "created"], [{ created_at: 5 }, "created_at"], [{ link_id: "" }, "link_id"], [{ actor_id: "" }, "actor_id"]]],
    ["add_bug_reference", reference, [[{ reference_id: "" }, "reference_id"], [{ source: 1 }, "source"], [{ target: { ...reference.target, bug_id: "7" } }, "target.bug_id"], [{ source: { ...reference.source, title: null } }, "source.title"], [{ source: { ...reference.source, ledger_id: " " } }, "source.ledger_id"], [{ created: "no" }, "created"], [{ created_at: "x" }, "created_at"]]],
    ["add_attachment", attachment, [[{ created_by: "b" }, "created_by"], [{ subject_kind: "task" }, "subject_kind"], [{ subject_id: "L-x" }, "subject_id"], [{ subject_kind: "bug", subject_id: "7" }, "subject_id"], [{ subject_kind: "item", subject_id: 7 }, "subject_id"], [{ char_length: 4 }, "byte_length"], [{ char_length: 0 }, "byte_length"], [{ byte_length: 16 * 1024 * 1024 + 1 }, "byte_length"], [{ char_length: -1 }, "char_length"], [{ hash: "F".repeat(64) }, "hash"], [{ hash: 1 }, "hash"], [{ created_at: "" }, "created_at"], [{ metadata: { role: 1 } }, "metadata"], [{ name: "" }, "name"]]],
    ["report_bug", report, [[{ bug_id: "B-0001" }, "bug_id"], [{ revision: 2 }, "revision"], [{ status: "open" }, "status"], [{ self_verified: true }, "self_verified"], [{ status: "confirmed" }, "self_verified"], [{ locations: [] }, "locations"], [{ locations: {} }, "locations"], [{ locations: [null] }, "locations[0]"],
      [{ locations: [place({ path: 1 })] }, "locations[0].path"], [{ locations: [place({ start_line: 0 })] }, "locations[0].start_line"], [{ locations: [place({ start_line: 3 })] }, "locations[0].end_line"], [{ locations: [place({ primary: false })] }, "locations[0].primary"], [{ locations: [place(), place()] }, "locations[1].primary"], [{ locations: [place({ truncated: 0 })] }, "locations[0].truncated"],
      [{ existing_bugs_on_same_file: {} }, "existing_bugs_on_same_file"], [{ existing_bugs_on_same_file: Array.from({ length: 11 }, () => hint()), existing_bugs_on_same_file_total: 11 }, "existing_bugs_on_same_file"], [{ existing_bugs_on_same_file_total: 0 }, "existing_bugs_on_same_file_total"],
      [{ existing_bugs_on_same_file: [hint({ bug_id: "7" })] }, "existing_bugs_on_same_file[0].bug_id"], [{ existing_bugs_on_same_file: [hint({ title: 1 })] }, "existing_bugs_on_same_file[0].title"], [{ existing_bugs_on_same_file: [hint({ verdict: "maybe" })] }, "existing_bugs_on_same_file[0].verdict"], [{ existing_bugs_on_same_file: [hint({ resolution: "gone" })] }, "existing_bugs_on_same_file[0].resolution"],
      [{ existing_bugs_on_same_file: [hint({ actionable: false })] }, "existing_bugs_on_same_file[0].actionable"], [{ existing_bugs_on_same_file: [hint({ canonical_bug_ref: 1 })] }, "existing_bugs_on_same_file[0].canonical_bug_ref"], [{ existing_bugs_on_same_file: [hint({ canonical_bug_ref: { ledger_id: "", bug_id: "B-001" } })] }, "existing_bugs_on_same_file[0].canonical_bug_ref.ledger_id"]]],
  ];
  const own = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll('"SELF"', JSON.stringify(ledger))) as Record<string, unknown>;

  it.each(cases)("of %s names the damaged field, and the intact reply still replays", (operation, valid, damages) => {
    const request = prepareWriteRequest({ ledger_id: ledger, operation, actor_id: "a", request_id: "r", payload: {} })!;
    const result = own(valid); expect(executeWriteWithReceipt(db, request, () => result)).toEqual(result);
    expect(lookupWriteReceipt(db, request)).toEqual(result);
    const save = db.prepare("UPDATE operation_receipts SET result_json=?");
    for (const [patch, field] of damages) {
      save.run(JSON.stringify(own({ ...valid, ...patch })));
      expect(() => lookupWriteReceipt(db, request), JSON.stringify(patch)).toThrowError(expect.objectContaining({ code: "INVALID_STORED_DATA", field: `result_json.${field}`, extra: { ledger_id: ledger, operation, request_id: "r" } }));
    }
    for (const body of ["[]", "null", "5"]) { save.run(body); expect(() => lookupWriteReceipt(db, request)).toThrowError(failure("INVALID_STORED_DATA", "result_json")); }
    let ran = false; expect(() => executeWriteWithReceipt(db, request, () => { ran = true; return result; })).toThrowError(failure("INVALID_STORED_DATA")); expect(ran).toBe(false);
  });
});
