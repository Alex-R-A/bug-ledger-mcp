import { describe, expect, it } from "vitest";
import { z } from "zod";
import { unknownParameterMessage } from "../src/parameter-hints.js";
import { timestampMillis, timestampSortKey, UNKNOWN_TIMESTAMP_SORT_KEY } from "../src/timestamps.js";
import { assertNotDeferredJsonNumber, isDeferredJsonNumber, MAX_FIELD_CHARS, parseStoredJson, preservesJsonNumber, stringifyJsonValue } from "../src/util.js";

describe("reading a timestamp", () => {
  it.each([
    ["2026-01-02T03:04:05Z", Date.UTC(2026, 0, 2, 3, 4, 5)], ["2026-01-02T03:04:05.006Z", Date.UTC(2026, 0, 2, 3, 4, 5, 6)], ["2026-01-02T03:04:05.6Z", Date.UTC(2026, 0, 2, 3, 4, 5, 600)],
    ["2026-01-02T03:04:05+05:30", Date.UTC(2026, 0, 1, 21, 34, 5)], ["2026-01-02T03:04:05-0530", Date.UTC(2026, 0, 2, 8, 34, 5)], ["2026-01-02T03:04:05.006+23:59", Date.UTC(2026, 0, 1, 3, 5, 5, 6)],
    ["2026-12-31T23:59:59.999Z", Date.UTC(2027, 0, 1) - 1], ["2028-02-29T00:00:00Z", Date.UTC(2028, 1, 29)], ["2000-02-29T00:00:00Z", Date.UTC(2000, 1, 29)], ["0100-01-01T00:00:00.000Z", Date.UTC(100, 0, 1)],
    ["0099-01-01T00:00:00.000Z", Date.parse("0099-01-01T00:00:00.000Z")], ["2026-01-02t03:04:05z", Date.UTC(2026, 0, 2, 3, 4, 5)],
  ])("gives the instant of %s", (value, instant) => { expect(timestampMillis(value)).toBe(instant); });

  it.each(["2026-00-10T00:00:00Z", "2026-13-10T00:00:00Z", "2026-01-00T00:00:00Z", "2026-01-32T00:00:00Z", "2026-04-31T00:00:00Z", "2026-02-29T00:00:00Z", "2100-02-29T00:00:00Z",
    "2026-01-01T24:00:00Z", "2026-01-01T00:60:00Z", "2026-01-01T00:00:60Z", "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:00+00:60", "2026-01-01T00:00:00-99:99",
    "2026-01-01", "2026-01-01T00:00Z", "2026-01-01T00:00:00", "2026-01-01 00:00:00Z", "2026-01-01T00:00:00.1234Z", " 2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z ", "+002026-01-01T00:00:00Z", "", null, 0, undefined, new Date(0)])("refuses %j instead of shifting it to a real date", value => {
    expect(timestampMillis(value)).toBeUndefined(); expect(timestampSortKey(value)).toBe(UNKNOWN_TIMESTAMP_SORT_KEY);
  });
});

describe("numbers in stored JSON", () => {
  it.each(["0", "0.0", "0e5", "1", "-1", "1.0", "1.50", "10e-1", "1E2", "100", "1e+2", "0.1", "1e21", "1.0e21", "123456789.125", "5e-324", "1.7976931348623157e308", "0.000001", "1e-7", "0.0000001", "9007199254740991", "100000000000000000000", "1000e-3", "0.00100e3"])("keeps %s", source => {
    expect(preservesJsonNumber(JSON.parse(source) as number, source)).toBe(true); expect(parseStoredJson(`[${source}]`, "data")).toEqual([Number(source)]);
  });
  it.each(["-0", "-0.0", "1e400", "9007199254740993", "0.1000000000000000055511151231257827", "1e-400", "123456789012345678901", "1.00000000000000001", "1e99999999999999999999", "0.30000000000000004441"])("refuses %s, which JavaScript would change", source => {
    expect(preservesJsonNumber(JSON.parse(source) as number, source)).toBe(false);
    expect(() => parseStoredJson(`{"a":${source}}`, "data", { item_id: "I" })).toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER", field: "data", extra: { item_id: "I" } }));
  });
  it("can put off the error so that a reader may still use the safe parts", () => {
    const value = parseStoredJson('{"bad":9007199254740993,"worse":-0,"good":1}', "data", {}, true) as Record<string, unknown>;
    expect(value.good).toBe(1); expect(isDeferredJsonNumber(value.bad)).toBe(true); expect(isDeferredJsonNumber(value.worse)).toBe(true);
    for (const safe of [value.good, null, undefined, {}, "x"]) { expect(isDeferredJsonNumber(safe)).toBe(false); expect(() => assertNotDeferredJsonNumber(safe)).not.toThrow(); }
    expect(() => assertNotDeferredJsonNumber(value.bad)).toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER" })); expect(() => JSON.stringify(value)).toThrowError(expect.objectContaining({ code: "UNREPRESENTABLE_JSON_NUMBER" }));
  });
  it("applies the number rules to numbers only", () => {
    for (const value of ["-0", "9007199254740993", null, true, [1.5, -1]]) expect(stringifyJsonValue(value, "data", true)).toBe(JSON.stringify(value));
    expect(stringifyJsonValue(2 ** 60)).toBe(String(2 ** 60)); expect(stringifyJsonValue(-0)).toBe("0");
    expect(stringifyJsonValue(Array.from({ length: MAX_FIELD_CHARS }, () => 0), "data", true)).toHaveLength(MAX_FIELD_CHARS * 2 + 1);
  });
});

describe("the message for a wrong parameter name", () => {
  const shape = z.strictObject({ ledger_id: z.string(), title: z.string(), bugs: z.array(z.string()), deep: z.array(z.strictObject({ inner: z.string() }).optional()).nullable().optional() }).shape;
  it("suggests a name only when one really corresponds", () => {
    const hint = (key: string) => unknownParameterMessage([key], shape)!;
    expect(hint("bug")).toContain('"bug": use bugs.'); expect(hint("the_title")).toContain('"the_title": use title.'); expect(hint("inner")).toContain('"inner" belongs inside deep.');
    for (const key of ["subtitle", "title_of", "id", "s"]) expect(hint(key)).toContain(`"${key}" is not accepted.`);
    expect(hint("x")).toMatch(/^Unknown parameter\. .* Accepted here: ledger_id, title, bugs, deep\.$/);
  });
  it("stays short for many or very long names", () => {
    const message = unknownParameterMessage([..."abcdefg"], shape)!; expect(message).toMatch(/^Unknown parameters\. /); expect(message).toContain('"e"'); expect(message).not.toContain('"f"');
    expect(unknownParameterMessage(["k".repeat(5000)], shape)!.length).toBeLessThan(200); expect(unknownParameterMessage(["x"], undefined)).toBeUndefined();
  });
});
