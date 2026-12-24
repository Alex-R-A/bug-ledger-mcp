import { createHash, randomBytes } from "node:crypto";

// Bound pathological stored or returned text without claiming a transport-byte
// guarantee or a total-record budget.
export const MAX_FIELD_CHARS = 40_000;
export const ATTACHMENT_LIMIT_BYTES = 16 * 1024 * 1024;

// Link and queue summaries must not repeat the entire task as its title.
export function itemTitle(content: string) {
  const first = content.trimStart().slice(0, 240).split(/[\r\n\u2028\u2029]/, 1)[0];
  const title = first.replace(/[\uD800-\uDBFF]$/, "");
  return title === content ? { title } : { title, title_truncated: true as const };
}
// Lowercasing can expand accepted input. Allow returned normalized identifiers
// to be used in filters without increasing the limit on new stored text.
export const MAX_NORMALIZED_LOOKUP_CHARS = MAX_FIELD_CHARS * 3;

// Error shaped for LLM self-correction: what failed, allowed values, one correct example.
export class LedgerError extends Error {
  code: string;
  retry: "never" | "same_request" | "after_refresh" | "after_delay" | "manual_decision";
  allowed?: string[];
  example?: unknown;
  extra?: Record<string, unknown>;
  field?: string;
  constructor(message: string, opts?: {
    code?: string;
    retry?: "never" | "same_request" | "after_refresh" | "after_delay" | "manual_decision";
    allowed?: string[];
    example?: unknown;
    extra?: Record<string, unknown>;
    field?: string;
  }) {
    super(message);
    this.code = opts?.code ?? "LEDGER_ERROR";
    this.retry = opts?.retry ?? "never";
    this.allowed = opts?.allowed;
    this.example = opts?.example;
    this.extra = opts?.extra;
    this.field = opts?.field;
  }
  toPayload(): Record<string, unknown> {
    // extra spread first so a stray extra key can never overwrite the canonical
    // code/error/retry/field/allowed/example the error contract guarantees.
    return {
      ...this.extra,
      code: this.code,
      error: this.message,
      retry: this.retry,
      ...(this.field ? { field: this.field } : {}),
      ...(this.allowed ? { allowed: this.allowed } : {}),
      ...(this.example !== undefined ? { example: this.example } : {}),
    };
  }
}

// SQLite TEXT cannot preserve an isolated UTF-16 surrogate. Opaque JSON instead
// escapes these code units and must retain its existing round-trip behavior.
export function assertWellFormedText(value: string, field: string): void {
  if (/[\uD800-\uDFFF]/u.test(value)) {
    throw new LedgerError(`${field} must not contain unpaired UTF-16 surrogates.`, {
      code: "INVALID_TEXT", field,
    });
  }
}

// Paths of Ledger databases this process has open. Opening and closing a
// second descriptor on one of them, or on a sidecar, releases this process's
// SQLite POSIX locks, so source capture refuses them.
export const openLedgerDatabasePaths = new Map<string, number>();

// Task and queue data must read back through JSON.parse with a reviver, which
// exhausts the stack at a lower nesting depth than JSON.stringify accepts.
export const MAX_JSON_DEPTH = 256;

function assertJsonDepth(value: unknown, field: string): void {
  // Iterative, and bounded by node count so a cyclic or very wide value cannot
  // run long: anything with more nodes than MAX_FIELD_CHARS is oversized anyway.
  const stack: [unknown, number][] = [[value, 0]];
  let visited = 0;
  while (stack.length) {
    const [entry, depth] = stack.pop()!;
    if (entry === null || typeof entry !== "object") continue;
    if (depth >= MAX_JSON_DEPTH) {
      throw new LedgerError(`${field} must not nest arrays or objects more than ${MAX_JSON_DEPTH} levels deep.`, { code: "JSON_TOO_DEEP", field });
    }
    for (const child of Object.values(entry)) {
      if (++visited > MAX_FIELD_CHARS) {
        throw new LedgerError(`${field} must not exceed ${MAX_FIELD_CHARS} serialized characters.`, { code: "INVALID_JSON", field });
      }
      stack.push([child, depth + 1]);
    }
  }
}

// safeIntegersOnly is the task and queue data mode: it also enforces exact
// numbers and MAX_JSON_DEPTH so every accepted value reads back.
export function stringifyJsonValue(value: unknown, field = "value", safeIntegersOnly = false): string | undefined {
  if (safeIntegersOnly) assertJsonDepth(value, field);
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === "number" && !Number.isFinite(entry)) {
      throw new LedgerError(`${field} must contain only finite numbers.`, {
        code: "INVALID_JSON_NUMBER", field,
      });
    }
    if (safeIntegersOnly && typeof entry === "number" && Number.isInteger(entry) && !Number.isSafeInteger(entry)) {
      throw new LedgerError(`${field} contains an integer outside the safe JSON range. Send exact large integers as strings.`, {
        code: "UNSAFE_JSON_INTEGER", field,
      });
    }
    if (safeIntegersOnly && typeof entry === "number" && Object.is(entry, -0)) {
      throw new LedgerError(`${field} contains a number that cannot be retained exactly. Send exact values as strings.`, {
        code: "UNREPRESENTABLE_JSON_NUMBER", field,
      });
    }
    return entry;
  });
}

// Snapshot upgrades need a new transaction; held-resource locks need release.
// Only the remaining BUSY family can recover by waiting in WAL setup.
export function sqliteLockKind(code: unknown): "busy" | "snapshot" | "locked" | undefined {
  if (typeof code !== "string") return undefined;
  if (code === "SQLITE_BUSY_SNAPSHOT") return "snapshot";
  if (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_")) return "busy";
  if (code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_")) return "locked";
  return undefined;
}

export const SEVERITIES = ["critical", "high", "medium", "low", "informational"] as const;
export const CONFIDENCES = ["super_high", "high", "medium", "low", "very_low"] as const;
export const VERDICTS = ["pending", "confirmed", "partial", "refuted"] as const;
export const RESOLUTIONS = ["open", "fixed", "already_fixed", "wont_fix"] as const;
// Generic seed derived from prior-art categories, project-specific values generalized.
export const CATEGORIES = [
  "security", "authorization", "logic_bug", "data_integrity", "performance",
  "memory", "concurrency", "async_flow", "error_handling", "dead_code",
  "maintainability", "api_contract", "database", "configuration", "other",
] as const;

// Normalize enum echo variants: case, surrounding space, internal
// spaces/hyphens, apostrophes ("WON'T FIX" -> wont_fix). Project keys are stored
// in this form, so changing it would split projects in existing databases.
export function normalizeEnum(input: string): string {
  return input.trim().toLowerCase().replace(/['’]/g, "").replace(/[\s-]+/g, "_");
}

// Tags also fold Unicode composition. Filters apply this to stored tags too, so
// tags saved in another composition still match.
export function normalizeTag(input: string): string {
  // Lowercasing can create a composable pair, e.g. J plus a caron.
  return normalizeEnum(input.normalize("NFC")).normalize("NFC");
}

// Tags are a free-form, normalized set, not a closed enum: any label is accepted,
// but the read-side filters already match by normalized identity (normalizeEnum +
// membership), so "Security Sweep", "security-sweep", and "SECURITY SWEEP" are one
// tag on read. Canonicalize on write so the stored form equals the matched form:
// normalize each label, reject labels that normalize to empty, then dedupe and
// sort. Reordering, re-casing, or repeating a tag set is then a true no-op rather
// than a spurious revision bump. Unlike categories, any nonempty normalized label
// remains valid.
export function canonicalTags(tags: string[]): string[] {
  if (!Array.isArray(tags)) {
    throw new LedgerError("tags must be an array of strings.", { code: "INVALID_TAG", field: "tags" });
  }
  const normalized: string[] = [];
  for (let index = 0; index < tags.length; index++) {
    const tag = tags[index];
    if (!Object.hasOwn(tags, index) || typeof tag !== "string") {
      throw new LedgerError(`Invalid tag at index ${index}: expected a string.`, {
        code: "INVALID_TAG", field: "tags", example: { tags: ["security-sweep"] }, extra: { index },
      });
    }
    const value = normalizeTag(tag);
    if (value.length === 0) {
      throw new LedgerError(`Invalid tag at index ${index}: ${JSON.stringify(tag)} normalizes to an empty label.`, {
        code: "INVALID_TAG",
        field: "tags",
        example: { tags: ["security-sweep"] },
        extra: { index },
      });
    }
    normalized.push(value);
  }
  return [...new Set(normalized)].sort();
}

export function parseEnum(input: string, allowed: readonly string[], field: string): string {
  const v = normalizeEnum(input);
  if (!allowed.includes(v)) {
    throw new LedgerError(`Invalid ${field}: "${input}"`, {
      code: "INVALID_ENUM",
      field,
      allowed: [...allowed],
      example: { [field]: allowed[0] },
    });
  }
  return v;
}

export function newLedgerId(): string {
  // Unguessable by design: a typoed or hallucinated id must fail loudly,
  // never land in a neighboring ledger.
  return "L-" + randomBytes(8).toString("hex");
}

export function formatBugId(seq: number | bigint): string {
  return "B-" + String(seq).padStart(3, "0");
}

// Lenient parse for LLM echo: "B-007", "b7", "007", "7" all mean seq 7.
export function parseBugId(input: string): number {
  const m = /^(?:[bB]-?)?0*(\d+)$/.exec(input.trim());
  if (!m) {
    throw new LedgerError(`Invalid bug id: "${input}"`, {
      code: "INVALID_BUG_ID",
      field: "bug_id",
      example: { bug_id: "B-007" },
    });
  }
  const seq = BigInt(m[1]);
  if (seq < 1n || seq > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new LedgerError(`Bug id is outside the supported safe-integer range: "${input}"`, {
      code: "INVALID_BUG_ID",
      field: "bug_id",
      extra: { maximum: Number.MAX_SAFE_INTEGER },
      example: { bug_id: "B-007" },
    });
  }
  return Number(seq);
}

export function nowIso(): string {
  return new Date().toISOString();
}

function equalJsonDecimals(left: string, right: string): boolean {
  const parts = (value: string) => {
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value)!;
    const fraction = match[3] ?? "";
    const digits = (match[2] + fraction).replace(/^0+/, "");
    const coefficient = digits.replace(/0+$/, "");
    return { coefficient: match[1] + coefficient, exponent: match[4] ?? "0", adjustment: digits.length - coefficient.length - fraction.length };
  };
  const a = parts(left), b = parts(right);
  if (a.coefficient !== b.coefficient) return false;
  if (a.coefficient === "") return true;
  // A JSON string cannot be long enough for its digit-count adjustment to
  // compensate an exponent outside the safe integer range.
  const ae = Number(a.exponent), be = Number(b.exponent);
  return Number.isSafeInteger(ae) && Number.isSafeInteger(be)
    && Number.isSafeInteger(ae + a.adjustment) && Number.isSafeInteger(be + b.adjustment)
    && ae + a.adjustment === be + b.adjustment;
}

export function preservesJsonNumber(value: number, source: string): boolean {
  if (!Number.isFinite(value) || Object.is(value, -0)) return false;
  const encoded = JSON.stringify(value);
  return source === encoded || equalJsonDecimals(source, encoded);
}

const deferredJsonNumberErrors = new WeakMap<object, LedgerError>();

export function isDeferredJsonNumber(value: unknown): boolean {
  return value !== null && typeof value === "object" && deferredJsonNumberErrors.has(value);
}

export function assertNotDeferredJsonNumber(value: unknown): void {
  if (value !== null && typeof value === "object") {
    const error = deferredJsonNumberErrors.get(value);
    if (error) throw error;
  }
}

export function parseStoredJson(value: string, field: string, identity: Record<string, unknown> = {}, deferNumericErrors = false): unknown {
  let deferredNumber: object | undefined;
  try {
    return JSON.parse(value, (_key, entry: unknown, context?: { source?: string }) => {
      if (typeof entry !== "number") return entry;
      if (typeof context?.source !== "string") {
        throw new LedgerError("This runtime cannot verify stored JSON number preservation.", {
          code: "UNSUPPORTED_JSON_NUMERIC_READ", field, retry: "manual_decision", extra: identity,
        });
      }
      if (!preservesJsonNumber(entry, context.source)) {
        if (!deferredNumber) {
          const error = new LedgerError(`Stored JSON in ${field} contains a number that cannot be retained without changing its value.`, {
            code: "UNREPRESENTABLE_JSON_NUMBER", field, retry: "manual_decision", extra: identity,
          });
          if (!deferNumericErrors) throw error;
          // Selected readers may ignore unsafe siblings. The private marker
          // rejects selection or serialization instead of becoming fake data.
          deferredNumber = Object.create(null) as object;
          deferredJsonNumberErrors.set(deferredNumber, error);
          Object.defineProperty(deferredNumber, "toJSON", { value: () => { throw error; } });
        }
        return deferredNumber;
      }
      return entry;
    });
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    if (error instanceof RangeError) {
      throw new LedgerError(`Stored JSON in ${field} exceeds the runtime's numeric-validation depth or size.`, {
        code: "FIELD_NOT_SERIALIZABLE", field, retry: "manual_decision", extra: identity,
      });
    }
    throw new LedgerError(`Invalid stored JSON in ${field}.`, {
      code: "INVALID_JSON", field, extra: identity,
    });
  }
}

export function parseJsonArray(s: string, field = "json_array", identity: Record<string, unknown> = {}): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    throw new LedgerError("Invalid JSON array: malformed stored JSON.", {
      code: "INVALID_JSON_ARRAY",
      field,
      extra: identity,
      example: ["security", "logic_bug"],
    });
  }
  if (!Array.isArray(parsed)) {
    throw new LedgerError("Invalid JSON array: expected an array.", {
      code: "INVALID_JSON_ARRAY",
      field,
      extra: identity,
      example: ["security", "logic_bug"],
    });
  }
  const invalidIndex = parsed.findIndex((value) => typeof value !== "string");
  if (invalidIndex !== -1) {
    throw new LedgerError(`Invalid JSON array: element at index ${invalidIndex} is not a string.`, {
      code: "INVALID_JSON_ARRAY",
      field,
      example: ["security", "logic_bug"],
      extra: { ...identity, index: invalidIndex },
    });
  }
  return parsed;
}

/** The text a reader shows for a stored value, and the hash that every chunked read of that value checks. */
export function storedValueText(value: unknown, root: string, identity: Record<string, unknown>): { displayed: string; hash: string } {
  assertNotDeferredJsonNumber(value);
  let encoded: string | undefined;
  try { encoded = stringifyJsonValue(value, root); }
  catch (error) {
    if (error instanceof LedgerError && error.code === "UNREPRESENTABLE_JSON_NUMBER") throw error;
    throw new LedgerError("The selected field cannot be serialized as a JSON value.", {
      code: "FIELD_NOT_SERIALIZABLE", field: "field_path", extra: identity,
    });
  }
  if (encoded === undefined) {
    throw new LedgerError("The selected field cannot be serialized as a JSON value.", {
      code: "FIELD_NOT_SERIALIZABLE", field: "field_path", extra: identity,
    });
  }
  return { displayed: typeof value === "string" ? value : encoded, hash: createHash("sha256").update(encoded, "utf8").digest("hex") };
}

export function splitsSurrogatePair(value: string, offset: number): boolean {
  if (offset <= 0 || offset >= value.length) return false;
  const before = value.charCodeAt(offset - 1), after = value.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function chunkEnd(displayed: string, offset: number, maxChars: number): number {
  let end = Math.min(displayed.length, offset + maxChars);
  if (splitsSurrogatePair(displayed, end)) end--;
  return end;
}

export function maxFieldChars(value: number | undefined, field: string, fallback = 4000): number {
  const chars = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(chars) || chars < 2 || chars > MAX_FIELD_CHARS) {
    throw new LedgerError(`${field} must be a safe integer between 2 and ${MAX_FIELD_CHARS}.`, { code: "INVALID_MAX_CHARS", field });
  }
  return chars;
}
