import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";

// Execute each real driver's state declarations and stdout handler against a
// real Node stream. One-byte writes force UTF-8 splits without depending on OS
// pipe scheduling. Full driver lifecycles are covered by the integration tests.
const drivers = [
  { name: "one-shot CLI", file: "mcp-call.mjs", start: "\nlet id = 0;", end: "\nfunction send(" },
  { name: "integration driver", file: "itest.mjs", start: "\nlet nextId = 1;", end: "\nfunction rpc(" },
];

type Response = { jsonrpc: string; id: number; result: { value: string } };

describe.each(drivers)("$name UTF-8 response framing", driver => {
  it.each([
    { name: "two-byte scalar", value: "caf\u00e9" },
    { name: "three-byte scalar", value: "\u4e2d" },
    { name: "four-byte scalar", value: "\ud83d\ude00" },
    { name: "mixed scalars and escaped newlines", value: "ASCII \u00e9 \u4e2d \ud83d\ude00\nnext line".repeat(20) },
  ])("preserves $name split across arbitrary byte boundaries", ({ value }) => {
    const source = readFileSync(new URL(`../scripts/${driver.file}`, import.meta.url), "utf8");
    const start = source.indexOf(driver.start), end = source.indexOf(driver.end);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const server = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const pending = runInNewContext(`${source.slice(start, end)}\npending;`, { server, clearTimeout }) as Map<number, { resolve: (response: Response) => void }>;
    const received: Response[] = [];
    const replies: Response[] = [
      { jsonrpc: "2.0", id: 7, result: { value } },
      { jsonrpc: "2.0", id: 8, result: { value: `after ${value}` } },
    ];
    try {
      for (const reply of replies) pending.set(reply.id, { resolve: response => { received.push(response); } });
      const bytes = Buffer.from(`${replies.map(reply => JSON.stringify(reply)).join("\n")}\n`, "utf8");
      expect(bytes.byteLength).toBeGreaterThan(bytes.toString("utf8").length);
      for (let index = 0; index < bytes.length; index++) server.stdout.write(bytes.subarray(index, index + 1));
      expect(received.map(response => response.result.value)).toEqual(replies.map(reply => reply.result.value));
      expect(received.map(response => response.id)).toEqual([7, 8]);
      expect(pending.size).toBe(0);
    } finally {
      server.stdin.destroy();
      server.stdout.destroy();
    }
  });
});
