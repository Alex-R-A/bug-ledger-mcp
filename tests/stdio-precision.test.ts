import { expect, it } from "vitest";
import { PassThrough, Writable } from "node:stream";
import { PrecisionStdioTransport } from "../src/stdio-precision.js";

it("rejects failed writes without crashing, retrying or waiting for drain", async () => {
  const source = new PassThrough(), errors: Error[] = [];
  let writes = 0, closes = 0;
  const dest = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) {
    writes++;
    setImmediate(() => done(Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
  } });
  const transport = new PrecisionStdioTransport(source, dest);
  transport.onerror = e => errors.push(e);
  transport.onclose = () => { closes++; };
  await transport.start();
  const response = { jsonrpc: "2.0" as const, id: 1, result: {} };
  await expect(transport.send(response)).rejects.toMatchObject({ code: "EPIPE" });
  await new Promise(resolve => setImmediate(resolve));
  expect(errors).toMatchObject([{ code: "EPIPE" }]);
  await expect(transport.send(response)).rejects.toThrow("closed");
  await transport.close();
  expect(writes).toBe(1);
  expect(closes).toBe(1);
  expect(source.listenerCount("data")).toBe(0);
  expect(dest.listenerCount("error")).toBe(0);
});

it("settles pending sends on close and absorbs a late pipe error", async () => {
  let finish!: (error: Error) => void;
  const dest = new Writable({ write(_chunk, _encoding, done) { finish = done; } });
  const transport = new PrecisionStdioTransport(new PassThrough(), dest);
  await transport.start();
  const pending = Promise.allSettled([1, 2].map(id => transport.send({ jsonrpc: "2.0", id, result: {} })));
  await transport.close();
  expect(await pending).toMatchObject([1, 2].map(() => ({ status: "rejected", reason: expect.any(Error) })));
  finish(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  await new Promise(resolve => setImmediate(resolve));
  expect(dest.listenerCount("error")).toBe(0);
  expect(dest.listenerCount("close")).toBe(0);
});

it("preserves framing, duplicate-key semantics and unrelated numbers while rejecting lossy evidence", async () => {
  const input = new PassThrough(), output = new PassThrough(), messages: Record<string, any>[] = [], errors: Error[] = [];
  const transport = new PrecisionStdioTransport(input, output);
  transport.onmessage = message => messages.push(message);
  transport.onerror = error => errors.push(error);
  await transport.start();
  const prefix = (id: number) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"add_list_item","arguments":`;
  const frames = [
    prefix(1) + `{"content":${JSON.stringify('caf\u00e9 "1e-400"')},"data":{"n":1e-400,"n":0.10}}}}`,
    prefix(2) + '{"data":{"n":0.10,"n":1e-400}}}}',
    prefix(3) + '{"data":{"n":0.1},"other":1e-400}}}',
    '{invalid json}',
    prefix(4) + '{"data":{"n":1.25e2}}}}',
  ].join("\r\n") + "\r\n";
  const bytes = Buffer.from(frames), split = bytes.indexOf(Buffer.from("\u00e9")) + 1;
  input.write(bytes.subarray(0, split));
  input.write(bytes.subarray(split));
  input.write(prefix(5) + '{"data":{"n":1e-400}}}'); // The SDK ignores a final partial frame.
  input.end();
  await new Promise(resolve => setImmediate(resolve));
  expect(errors).toHaveLength(1);
  expect(messages.map(message => message.id)).toEqual([1, 2, 3, 4]);
  const args = (index: number) => messages[index].params.arguments;
  expect(args(0)).toMatchObject({ content: 'caf\u00e9 "1e-400"', data: { n: 0.1 } });
  expect(Object.is(args(1).data.n, -0)).toBe(true);
  expect(args(2)).toEqual({ data: { n: 0.1 }, other: 0 });
  expect(args(3).data.n).toBe(125);
  await transport.close();
});

it("handles large arrays and long exact exponent spellings without recursion or argument spreading", async () => {
  const input = new PassThrough(), output = new PassThrough(), messages: Record<string, any>[] = [];
  const transport = new PrecisionStdioTransport(input, output);
  transport.onmessage = message => messages.push(message);
  await transport.start();
  const prefix = (id: number) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"create_list","arguments":{"data":`;
  input.write(prefix(1) + `[${"0,".repeat(100_000)}1e-400]}}}\n`);
  input.write(prefix(2) + `{"n":1e+${"0".repeat(100_000)}1}}}}\n`);
  input.end();
  await new Promise(resolve => setImmediate(resolve));
  expect(messages).toHaveLength(2);
  expect(Object.is(messages[0].params.arguments.data.at(-1), -0)).toBe(true);
  expect(messages[1].params.arguments.data.n).toBe(10);
  await transport.close();
});
