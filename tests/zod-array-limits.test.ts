import { expect, it } from "vitest";
import { z } from "zod";

it("rejects oversized bounded arrays before validating their elements", () => {
  let calls = 0;
  const value = z.array(z.string().refine(() => { calls++; return false; })).max(2);
  const result = value.safeParse(["one", "two", "three"]);
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error.issues.map(issue => issue.code)).toEqual(["too_big"]);
  expect(calls).toBe(0);
});
