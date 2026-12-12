import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { multiTextMatcher, registerTextContains, textMatcher } from "../src/text-search.js";

describe("whole-word matching at the edges of a text", () => {
  const whole = (query: string, text: string) => textMatcher(query, true)(text);
  it("finds a word at the start, at the end, alone, and after a partial match", () => {
    for (const text of ["cat", "cat sat", "a cat", "concat cat", "cats cat", "(cat)", "cat-like"]) expect(whole("cat", text), text).toBe(true);
    for (const text of ["", "cats", "concat", "cat_", "cat1", "concats"]) expect(whole("cat", text), text).toBe(false);
  });
  it("reads a character outside the basic plane as one letter or one symbol", () => {
    const letter = "\u{20000}", symbol = "\u{1F600}", lowest = "\u{10000}", highest = "\u{10FC00}";
    for (const text of [`${letter}cat`, `cat${letter}`, `x${letter}cat`, `${lowest}cat`]) expect(whole("cat", text), JSON.stringify(text)).toBe(false);
    for (const text of [`${symbol}cat`, `cat${symbol}`, `${letter}${symbol}cat${symbol}${letter}`, `${highest}cat`]) expect(whole("cat", text), JSON.stringify(text)).toBe(true);
  });
  it("treats half of a broken character pair as no letter", () => {
    for (const text of ["\udc00cat", "\ud840cat", "x\udc00cat", "\ud840xx cat", "\udfffcat"]) expect(whole("cat", text), JSON.stringify(text)).toBe(true);
  });
});

describe("matching several terms in one record", () => {
  it("collects matches across texts and reports completion only when every term was found", () => {
    const start = multiTextMatcher(["alpha", "beta"]), first = start();
    expect(first.found).toEqual([false, false]);
    expect(first.add("ALPHA")).toBe(false); expect(first.add("alpha again")).toBe(false); expect(first.found).toEqual([true, false]);
    expect(first.add("betamax")).toBe(true); expect(first.found).toEqual([true, true]);
    expect(start().found).toEqual([false, false]);
  });
  it("matches parts of words unless whole words are asked for", () => {
    expect(multiTextMatcher(["cat"])().add("concat")).toBe(true); expect(multiTextMatcher(["cat"], true)().add("concat")).toBe(false);
  });
});

describe("the SQL text search function", () => {
  let db: InstanceType<typeof Database>;
  beforeEach(() => { db = new Database(":memory:"); registerTextContains(db); });
  afterEach(() => { db.close(); });
  const contains = (value: unknown, query: unknown) => db.prepare("SELECT ledger_text_contains(?,?)").pluck().get(value, query);
  it("follows a query that changes between rows", () => {
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT, query TEXT)");
    const insert = db.prepare("INSERT INTO t (body,query) VALUES (?,?)");
    for (const row of [["Red fox", "red"], ["Red fox", "blue"], ["Blue jay", "blue"], ["Blue jay", "red"], ["Red", "RED"]]) insert.run(...row);
    expect(db.prepare("SELECT id FROM t WHERE ledger_text_contains(body,query) ORDER BY id").pluck().all()).toEqual([1, 3, 5]);
  });
  it("never matches a value or query that is not text", () => {
    for (const [value, query] of [[null, "n"], [12, "1"], [Buffer.from("red"), "red"], ["1", 1], ["null", null]]) expect(contains(value, query)).toBe(0);
  });
  it("can be registered again on the same connection", () => { expect(() => registerTextContains(db)).not.toThrow(); expect(contains("red", "RED")).toBe(1); });
});
