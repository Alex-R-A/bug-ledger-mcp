import { expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { PrecisionStdioTransport } from "../src/stdio-precision.js";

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
