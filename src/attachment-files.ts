import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Db } from "./db.js";
import { refuseOpenDatabase } from "./locations.js";
import { openCapturedSource } from "./native-capture.js";
import { addAttachment, attachmentSubject, getLedger, requireOpenLedger, ATTACHMENT_LIMIT_BYTES, type AttachmentMetadata } from "./ops.js";
import { assertWellFormedText, LedgerError } from "./util.js";
import { executeWriteWithReceipt, lookupWriteReceipt, prepareWriteRequest } from "./write-receipts.js";

type AttachmentDirectory = { path: string; dev: bigint; ino: bigint };
type FileAttachmentArgs = Omit<Parameters<typeof addAttachment>[1], "content" | "request_id"> & {
  path: string;
  expected_sha256: string;
  expected_bytes?: number;
  request_id: string;
};

export function resolveAttachmentDirectory(configured: string): AttachmentDirectory | LedgerError {
  const failure = new LedgerError("Set LEDGER_ATTACHMENT_DIR to an existing absolute directory and restart Ledger.", {
    code: "ATTACHMENT_DIRECTORY_UNAVAILABLE", retry: "manual_decision",
  });
  if (!isAbsolute(configured)) return failure;
  try {
    const path = realpathSync.native(configured);
    const stat = statSync(path, { bigint: true });
    return stat.isDirectory() ? { path, dev: stat.dev, ino: stat.ino } : failure;
  } catch (cause) {
    failure.cause = cause;
    return failure;
  }
}

function openAttachmentFile(directory: AttachmentDirectory, path: string): number {
  try {
    return openCapturedSource(directory.path, path, directory.dev, directory.ino);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "LOCATION_CAPTURE_UNSUPPORTED" || code === "LOCATION_CAPTURE_UNAVAILABLE") {
      throw new LedgerError("The confined file reader is unavailable. Use the shell upload helper or supply text to add_attachment.", {
        code: "ATTACHMENT_FILE_READER_UNAVAILABLE", field: "path", retry: "manual_decision",
      });
    }
    if (code !== "NATIVE_CAPTURE_CHANGED" && code !== "LOCATION_CAPTURE_IO") throw cause;
    throw unavailableFile(cause);
  }
}

function unavailableFile(cause?: unknown): LedgerError {
  const error = new LedgerError("Use a regular file beneath LEDGER_ATTACHMENT_DIR with a path free of symlinks and hard links. If the configured directory was replaced, restart Ledger.", {
    code: "ATTACHMENT_FILE_UNAVAILABLE", field: "path", retry: "after_refresh",
  });
  error.cause = cause;
  return error;
}

function readAttachmentFile(directory: AttachmentDirectory, path: string, expectedHash: string, expectedBytes?: number): string {
  // The inspected name must identify a single-link file before the kernel-confined open.
  let inspected;
  try {
    inspected = lstatSync(join(directory.path, path), { bigint: true });
  } catch (cause) {
    throw unavailableFile(cause);
  }
  if (!inspected.isFile() || inspected.nlink !== 1n) throw unavailableFile();
  refuseOpenDatabase(path, inspected, "attachment");
  const fd = openAttachmentFile(directory, path);
  const changed = () => new LedgerError("The file changed while it was read. Verify its size and checksum before retrying.", {
    code: "ATTACHMENT_FILE_CHANGED", field: "path", retry: "after_refresh",
  });
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw unavailableFile();
    if (before.dev !== inspected.dev || before.ino !== inspected.ino || before.ctimeNs !== inspected.ctimeNs) throw changed();
    if (before.size > BigInt(ATTACHMENT_LIMIT_BYTES)) {
      throw new LedgerError("The evidence file exceeds the 16 MiB attachment limit.", {
        code: "ATTACHMENT_TOO_LARGE", field: "path", extra: { limit_bytes: ATTACHMENT_LIMIT_BYTES },
      });
    }
    const length = Number(before.size);
    if (expectedBytes !== undefined && expectedBytes !== length) {
      throw new LedgerError("The evidence file size differs from expected_bytes.", {
        code: "ATTACHMENT_SIZE_MISMATCH", field: "expected_bytes", extra: { byte_length: length },
      });
    }
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length;) {
      const count = readSync(fd, bytes, offset, length - offset, offset);
      if (count === 0) throw changed();
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || after.nlink !== 1n) {
      throw changed();
    }
    if (createHash("sha256").update(bytes).digest("hex") !== expectedHash) {
      throw new LedgerError("The evidence file hash differs from expected_sha256. Verify the selected file and checksum.", {
        code: "ATTACHMENT_HASH_MISMATCH", field: "expected_sha256",
      });
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new LedgerError("The evidence file must contain valid UTF-8.", { code: "INVALID_ATTACHMENT_CONTENT", field: "path" });
    }
  } finally {
    closeSync(fd);
  }
}

export function addAttachmentFromFile(db: Db, directory: AttachmentDirectory | LedgerError, args: FileAttachmentArgs): AttachmentMetadata {
  const { path, expected_sha256, expected_bytes, request_id, ...attachment } = args;
  assertWellFormedText(path, "path");
  if (!path.trim() || path.includes("\0") || path.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new LedgerError("Use a relative path under LEDGER_ATTACHMENT_DIR with ordinary file and directory names.", {
      code: "INVALID_ATTACHMENT_PATH", field: "path",
    });
  }
  if (!/^[a-f0-9]{64}$/i.test(expected_sha256)) {
    throw new LedgerError("Supply the file's 64-digit hexadecimal SHA-256.", { code: "INVALID_ATTACHMENT_HASH", field: "expected_sha256" });
  }
  const hash = expected_sha256.toLowerCase();
  const request = prepareWriteRequest({
    ledger_id: attachment.ledger_id, actor_id: attachment.actor_id, operation: "add_attachment_from_file", request_id,
    payload: { ...attachment, path, expected_sha256: hash, expected_bytes },
  });
  if (!request) throw new LedgerError("A stable request_id is required for file uploads.", { code: "INVALID_TEXT", field: "request_id" });
  const verify = (result: AttachmentMetadata): AttachmentMetadata => {
    if (result.hash !== hash || (expected_bytes !== undefined && result.byte_length !== expected_bytes)) {
      throw new LedgerError("The attachment result differs from the requested file identity.", {
        code: "INVALID_STORED_DATA", retry: "manual_decision", extra: { attachment_id: result.attachment_id },
      });
    }
    return result;
  };
  const saved = lookupWriteReceipt<AttachmentMetadata>(db, request);
  if (saved !== undefined) return verify(saved);
  try {
    db.transaction(() => {
      getLedger(db, attachment.ledger_id);
      attachmentSubject(db, attachment, "write");
      requireOpenLedger(db, attachment.ledger_id, {});
    })();
  } catch (error) {
    // A matching upload may have committed before the owner was sealed or moved.
    const completed = lookupWriteReceipt<AttachmentMetadata>(db, request);
    if (completed !== undefined) return verify(completed);
    throw error;
  }
  let content: string;
  try {
    if (directory instanceof LedgerError) throw directory;
    content = readAttachmentFile(directory, path, hash, expected_bytes);
  } catch (error) {
    // A matching request may have completed and removed its file concurrently.
    const completed = lookupWriteReceipt<AttachmentMetadata>(db, request);
    if (completed !== undefined) return verify(completed);
    throw error;
  }
  return verify(executeWriteWithReceipt(db, request, () => verify(addAttachment(db, { ...attachment, content }))));
}
