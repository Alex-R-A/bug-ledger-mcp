import { describe, expect, it } from "vitest";
import {
  canonicalTags,
  LedgerError,
  newLedgerId,
  normalizeEnum,
  parseBugId,
  parseEnum,
  parseJsonArray,
} from "../src/util.js";

describe("JSON array parsing", () => {
  it("parses stable string arrays from JSON", () => {
    expect(parseJsonArray("[\"security\", \"logic_bug\"]")).toEqual(["security", "logic_bug"]);
    expect(parseJsonArray("[  \"  \", \"tag\" ]")).toEqual(["  ", "tag"]);
  });

  it("throws on malformed JSON", () => {
    expect(() => parseJsonArray('["security",')).toThrowError(expect.objectContaining({
      code: "INVALID_JSON_ARRAY",
      message: expect.stringContaining("Invalid JSON array:"),
      field: "json_array",
    }));
  });

  it("throws a LedgerError for non-array payloads", () => {
    expect(() => parseJsonArray("null")).toThrowError(
      expect.objectContaining({
        code: "INVALID_JSON_ARRAY",
        message: "Invalid JSON array: expected an array.",
        field: "json_array",
      }),
    );
    expect(() => parseJsonArray("\"security\"")).toThrowError(
      expect.objectContaining({
        code: "INVALID_JSON_ARRAY",
        message: "Invalid JSON array: expected an array.",
        field: "json_array",
      }),
    );
  });

  it("throws a LedgerError for arrays with non-string elements", () => {
    expect(() => parseJsonArray("[\"security\", 7, true]"))
      .toThrowError(expect.objectContaining({
        code: "INVALID_JSON_ARRAY",
        message: "Invalid JSON array: element at index 1 is not a string.",
        field: "json_array",
        extra: { index: 1 },
      }));
  });

    it("handles non-Error JSON.parse exceptions as stringified message text", () => {
    const original = JSON.parse;
    JSON.parse = (() => {
      throw { reason: "not-an-error" };
    }) as typeof JSON.parse;
    try {
      expect(() => parseJsonArray("[\"security\"]"))
        .toThrowError(expect.objectContaining({
          code: "INVALID_JSON_ARRAY",
          field: "json_array",
          example: ["security", "logic_bug"],
        }));
    } finally {
      JSON.parse = original;
    }
  });
});

describe("enum normalization", () => {
  it("normalizes separators and case", () => {
    expect(normalizeEnum("  already   FIXED ")).toBe("already_fixed");
    expect(normalizeEnum("WON'T FIX")).toBe("wont_fix");
    expect(normalizeEnum("logic - bug")).toBe("logic_bug");
    expect(normalizeEnum("Super-High")).toBe("super_high");
  });

  it("validates allowed enums and preserves the allowed labels in errors", () => {
    const allowed = ["open", "closed"];
    expect(parseEnum("  CLOSED  ", allowed, "status")).toBe("closed");
    try {
      parseEnum("pending", allowed, "status");
      expect.unreachable("invalid enum should not pass");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      const payload = (error as LedgerError).toPayload();
      expect(payload).toEqual(expect.objectContaining({
        code: "INVALID_ENUM",
        field: "status",
        allowed,
        example: { status: "open" },
      }));
    }
  });
});

describe("tag canonicalization", () => {
  it("normalizes, deduplicates, and sorts tags", () => {
    expect(canonicalTags(["Security", "security", "security-fix", "security fix", "BUG"])).toEqual([
      "bug",
      "security",
      "security_fix",
    ]);
  });

  it("rejects tags that normalize to an empty string", () => {
    for (const invalid of ["", "   ", "'", "\u2019"]) {
      expect(() => canonicalTags([invalid])).toThrowError(expect.objectContaining({
        code: "INVALID_TAG",
        field: "tags",
      }));
    }
  });

  it("reports which index is invalid in a partially bad tag list", () => {
    try {
      canonicalTags(["audit", "", "security"]);
      expect.unreachable("empty tag should fail");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).toPayload()).toMatchObject({ index: 1 });
    }
  });
});

describe("bug id parsing", () => {
  it("accepts lenient numeric formats and trims whitespace", () => {
    expect(parseBugId("B-7")).toBe(7);
    expect(parseBugId("b7")).toBe(7);
    expect(parseBugId("  007 ")).toBe(7);
    expect(parseBugId("7")).toBe(7);
  });

  it("rejects ids outside the safe integer range", () => {
    expect(() => parseBugId("0")).toThrowError(expect.objectContaining({
      code: "INVALID_BUG_ID",
      message: expect.stringContaining("Bug id is outside the supported safe-integer range"),
    }));
    expect(() => parseBugId("B-9007199254740993")).toThrowError(expect.objectContaining({
      code: "INVALID_BUG_ID",
      message: expect.stringContaining("Bug id is outside the supported safe-integer range"),
    }));
  });
});

describe("ledger id generation", () => {
  it("creates ids in the documented machine format", () => {
    const generated = newLedgerId();
    expect(generated).toMatch(/^L-[0-9a-f]{16}$/);
  });

  it("does not produce a stable id in a small sample", () => {
    const values = new Set(Array.from({ length: 32 }, () => newLedgerId()));
    expect(values.size).toBe(32);
  });
});
