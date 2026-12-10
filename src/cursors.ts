import { LedgerError, stringifyJsonValue } from "./util.js";

export const MAX_CURSOR_CHARS = 1_048_576;

// Preserve existing token bytes; bound continuation state before returning it.
export function encodeBoundedCursor(value: unknown, maxChars = MAX_CURSOR_CHARS): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > MAX_CURSOR_CHARS) {
    throw new LedgerError("The cursor size limit must be a positive safe integer.", {
      code: "INVALID_CURSOR_LIMIT", field: "cursor",
    });
  }
  let serialized: string | undefined;
  try { serialized = stringifyJsonValue(value, "cursor"); }
  catch {
    throw new LedgerError("The continuation state cannot be serialized without losing a value.", {
      code: "INVALID_CURSOR_STATE", field: "cursor", retry: "manual_decision",
    });
  }
  if (serialized === undefined) {
    throw new LedgerError("The continuation state cannot be serialized.", {
      code: "INVALID_CURSOR_STATE", field: "cursor", retry: "manual_decision",
    });
  }
  const encodedLength = Math.ceil(Buffer.byteLength(serialized, "utf8") * 4 / 3);
  if (encodedLength > maxChars) {
    throw new LedgerError("The continuation state exceeds the supported cursor size. Use more selective filters or a smaller selection.", {
      code: "CURSOR_TOO_LARGE", field: "cursor", retry: "manual_decision",
      extra: { max_cursor_chars: maxChars },
    });
  }
  return Buffer.from(serialized, "utf8").toString("base64url");
}
