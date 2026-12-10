import type { Db } from "./db.js";
import { LedgerError, assertWellFormedText } from "./util.js";

export const ATTACHMENT_METADATA_MAX_CHARS = 4000;
export const ATTACHMENT_METADATA_LABEL_MAX_CHARS = 128;
export const ATTACHMENT_METADATA_ADDRESS_MAX_CHARS = 256;
export const ATTACHMENT_METADATA_MAX_REFS = 32;
export const ATTACHMENT_METADATA_MAX_PATH_DEPTH = 16;
export const ATTACHMENT_HASH_KINDS = ["attachment_content", "item_field"] as const;
export type AttachmentHashKind = typeof ATTACHMENT_HASH_KINDS[number];
// Producer declarations describe creation-time provenance. They confer no
// execution permission, publicness, or verified compatibility.
export interface AttachmentContext {
  ledger_id: string;
  kind: "ledger" | "bug" | "item";
  record_id?: string;
}
export interface AttachmentReference {
  ledger_id: string;
  kind: "attachment" | "item";
  record_id: string;
  field_path?: string[];
  hash?: string;
  hash_kind?: AttachmentHashKind;
}
export interface AttachmentMetadataInput {
  role?: string;
  language?: string;
  entry_ref?: AttachmentReference;
  input_refs?: AttachmentReference[];
  compatibility?: string;
  context?: AttachmentContext;
}

function invalid(field: string, message: string): never {
  throw new LedgerError(message, { code: "INVALID_ATTACHMENT_METADATA", field });
}

function object(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(field, `${field} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${field}.${key}`, `Unknown ${field} field: ${key}.`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max = ATTACHMENT_METADATA_ADDRESS_MAX_CHARS, allowBlank = false): string {
  if (typeof value !== "string" || (!allowBlank && !value.trim()) || value.length > max) {
    invalid(field, `${field} must be ${allowBlank ? "" : "nonblank "}text of at most ${max} characters.`);
  }
  assertWellFormedText(value, field);
  return value;
}

export function attachmentMetadataLabel(value: unknown, field: string): string {
  return text(value, field, ATTACHMENT_METADATA_LABEL_MAX_CHARS);
}

export function normalizeAttachmentHash(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new LedgerError(`${field} must be a SHA-256 hexadecimal digest.`, { code: "INVALID_HASH", field });
  }
  return value.toLowerCase();
}

export function normalizeAttachmentContext(value: unknown, field = "expected_context"): AttachmentContext {
  const entry = object(value, field, ["ledger_id", "kind", "record_id"]);
  const ledger_id = text(entry.ledger_id, `${field}.ledger_id`);
  if (entry.kind !== "ledger" && entry.kind !== "bug" && entry.kind !== "item") invalid(`${field}.kind`, `${field}.kind must be ledger, bug, or item.`);
  const kind = entry.kind;
  if (kind === "ledger") {
    if (entry.record_id !== undefined && entry.record_id !== ledger_id) invalid(`${field}.record_id`, `A ledger context record_id must equal its ledger_id.`);
    return { ledger_id, kind, record_id: ledger_id };
  }
  return { ledger_id, kind, record_id: text(entry.record_id, `${field}.record_id`, ATTACHMENT_METADATA_ADDRESS_MAX_CHARS, kind === "item") };
}

function reference(value: unknown, field: string): AttachmentReference {
  const entry = object(value, field, ["ledger_id", "kind", "record_id", "field_path", "hash", "hash_kind"]);
  const ledger_id = text(entry.ledger_id, `${field}.ledger_id`);
  if (entry.kind !== "attachment" && entry.kind !== "item") invalid(`${field}.kind`, `${field}.kind must be attachment or item.`);
  const result: AttachmentReference = { ledger_id, kind: entry.kind,
    record_id: text(entry.record_id, `${field}.record_id`, ATTACHMENT_METADATA_ADDRESS_MAX_CHARS, entry.kind === "item") };
  if (entry.field_path !== undefined) {
    if (result.kind !== "item" || !Array.isArray(entry.field_path) || entry.field_path.length < 1 || entry.field_path.length > ATTACHMENT_METADATA_MAX_PATH_DEPTH) {
      invalid(`${field}.field_path`, `field_path requires an item and between 1 and ${ATTACHMENT_METADATA_MAX_PATH_DEPTH} segments.`);
    }
    result.field_path = Array.from(entry.field_path, (segment, index) => {
      const pathField = `${field}.field_path[${index}]`;
      if (typeof segment !== "string" || segment.length > ATTACHMENT_METADATA_ADDRESS_MAX_CHARS) invalid(pathField, `Field path segments must be strings of at most ${ATTACHMENT_METADATA_ADDRESS_MAX_CHARS} characters.`);
      // JSON keys are preserved as escapes, unlike IDs stored as SQLite TEXT.
      return segment;
    });
  }
  if (entry.hash !== undefined || entry.hash_kind !== undefined) {
    if (!ATTACHMENT_HASH_KINDS.includes(entry.hash_kind as AttachmentHashKind)) invalid(`${field}.hash_kind`, `hash_kind must identify the declared hash domain.`);
    result.hash = normalizeAttachmentHash(entry.hash, `${field}.hash`);
    result.hash_kind = entry.hash_kind as AttachmentHashKind;
    if ((result.hash_kind === "attachment_content" && result.kind !== "attachment")
      || (result.hash_kind === "item_field" && (result.kind !== "item" || !result.field_path))) {
      invalid(`${field}.hash_kind`, `The declared hash domain must match the qualified reference.`);
    }
  }
  return result;
}

export function normalizeAttachmentMetadata(value: unknown): AttachmentMetadataInput {
  const entry = object(value, "metadata", ["role", "language", "entry_ref", "input_refs", "compatibility", "context"]);
  const result: AttachmentMetadataInput = {};
  for (const key of ["role", "language", "compatibility"] as const) {
    if (entry[key] !== undefined) result[key] = attachmentMetadataLabel(entry[key], `metadata.${key}`);
  }
  if (entry.entry_ref !== undefined) result.entry_ref = reference(entry.entry_ref, "metadata.entry_ref");
  if (entry.input_refs !== undefined) {
    if (!Array.isArray(entry.input_refs) || entry.input_refs.length + (result.entry_ref ? 1 : 0) > ATTACHMENT_METADATA_MAX_REFS) {
      invalid("metadata.input_refs", `metadata may contain at most ${ATTACHMENT_METADATA_MAX_REFS} references.`);
    }
    result.input_refs = Array.from(entry.input_refs, (entry, index) => reference(entry, `metadata.input_refs[${index}]`));
  }
  if (entry.context !== undefined) result.context = normalizeAttachmentContext(entry.context, "metadata.context");
  if (JSON.stringify(result).length > ATTACHMENT_METADATA_MAX_CHARS) invalid("metadata", `metadata must not exceed ${ATTACHMENT_METADATA_MAX_CHARS} serialized characters.`);
  return result;
}

export function readAttachmentMetadata(value: unknown): AttachmentMetadataInput | undefined {
  if (value === null) return undefined;
  try {
    if (typeof value !== "string" || value.length > ATTACHMENT_METADATA_MAX_CHARS) throw new Error();
    return normalizeAttachmentMetadata(JSON.parse(value));
  } catch {
    throw new LedgerError("Invalid stored attachment producer metadata.", { code: "INVALID_STORED_DATA", field: "metadata" });
  }
}

export function requireAttachmentReferences(db: Db, metadata: AttachmentMetadataInput): void {
  const refs = [...(metadata.entry_ref ? [metadata.entry_ref] : []), ...(metadata.input_refs ?? [])];
  for (const [index, ref] of refs.entries()) {
    const field = metadata.entry_ref && index === 0 ? "metadata.entry_ref" : `metadata.input_refs[${index - (metadata.entry_ref ? 1 : 0)}]`;
    const owner = ref.kind === "attachment"
      ? db.prepare("SELECT ledger_id FROM attachments WHERE id=?").get(ref.record_id) as { ledger_id: string } | undefined
      : db.prepare("SELECT l.ledger_id FROM list_items i JOIN lists l ON l.id=i.list_id WHERE i.id=?").get(ref.record_id) as { ledger_id: string } | undefined;
    if (owner && owner.ledger_id !== ref.ledger_id) {
      throw new LedgerError("The referenced record belongs to another ledger.", {
        code: "ATTACHMENT_REFERENCE_MISMATCH", field, extra: { reference: ref, current_ledger_id: owner.ledger_id },
      });
    }
    if (!owner && !(ref.kind === "item" && db.prepare("SELECT 1 FROM work_events WHERE ledger_id=? AND subject_kind='item' AND subject_id=? LIMIT 1").get(ref.ledger_id, ref.record_id))) {
      throw new LedgerError("The qualified attachment reference does not exist.", {
        code: "ATTACHMENT_REFERENCE_NOT_FOUND", field, extra: { reference: ref },
      });
    }
  }
}
