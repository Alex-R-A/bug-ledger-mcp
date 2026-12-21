import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { serializeMessage, STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Readable, Transform, type TransformCallback, Writable } from "node:stream";
import { ATTACHMENT_LIMIT_BYTES, preservesJsonNumber } from "./util.js";

// Preserve numeric input when saving evidence or testing exact equality.
const protectedFields: Record<string, readonly string[]> = {
  search_tasks: ["data_filter"],
  create_list: ["data"],
  add_list_item: ["data", "child_list_data"],
  mark_list_items_done: ["resolution"],
  edit_task: ["data"],
  enqueue_queue_item: ["data", "items"],
  finish_queue_item: ["result"],
};
const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Input has already passed JSON.parse, so quoted strings and number tokens can
// be located without interpreting objects recursively or rewriting valid frames.
function eachNumber(text: string, visit: (start: number, end: number, token: string) => void): void {
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i++;
    } else if (char === "-" || (char >= "0" && char <= "9")) {
      numberToken.lastIndex = i;
      const match = numberToken.exec(text);
      if (!match) throw new Error("Cannot inspect a valid JSON numeric token.");
      visit(i, numberToken.lastIndex, match[0]);
      i = numberToken.lastIndex;
    } else i++;
  }
}

function protectFrame(frame: Buffer): Buffer {
  const text = frame.toString("utf8");
  let request: Record<string, unknown> | undefined;
  try { request = object(JSON.parse(text)); } catch { return frame; }
  if (request?.method !== "tools/call") return frame;
  const params = object(request.params), args = object(params?.arguments), name = params?.name;
  if (typeof name !== "string" || !Object.hasOwn(protectedFields, name) || !args) return frame;
  const fields = protectedFields[name];
  if (!fields.some(field => Object.hasOwn(args, field))) return frame;

  const bad: { start: number; end: number }[] = [];
  eachNumber(text, (start, end, token) => {
    if (!preservesJsonNumber(Number(token), token)) bad.push({ start, end });
  });
  if (bad.length === 0) return frame;

  // In a shadow copy every safe number becomes zero and every unsafe token a
  // unique positive index. JSON.parse applies the SDK's duplicate-key rules.
  const indices = new Map(bad.map((span, index) => [span.start, index + 1]));
  const pieces: string[] = [];
  let offset = 0;
  eachNumber(text, (start, end) => {
    pieces.push(text.slice(offset, start), String(indices.get(start) ?? 0));
    offset = end;
  });
  pieces.push(text.slice(offset));
  const shadow = object(JSON.parse(pieces.join("")));
  const shadowArgs = object(object(shadow?.params)?.arguments);
  if (!shadowArgs) return frame;
  const pending: unknown[] = fields.filter(field => Object.hasOwn(shadowArgs, field)).map(field => shadowArgs[field]);
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "number" && value > 0) {
      const span = bad[value - 1];
      if (!span) throw new Error("Cannot identify a JSON numeric token.");
      // Signed zero survives the SDK parser and is rejected by the JSON validators.
      return Buffer.from(text.slice(0, span.start) + "-0" + text.slice(span.end), "utf8");
    }
    if (Array.isArray(value)) { for (const child of value) pending.push(child); }
    else if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return frame;
}

class PrecisionInput extends Transform {
  private fragments: Buffer[] = [];
  private length = 0;

  private append(value: Buffer): void {
    if (value.length) { this.fragments.push(value); this.length += value.length; }
  }

  private consume(): Buffer {
    const result = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments, this.length);
    this.fragments = []; this.length = 0;
    return result;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      let start = 0, newline: number;
      while ((newline = chunk.indexOf(10, start)) !== -1) {
        this.append(chunk.subarray(start, newline + 1));
        const frame = this.consume(), line = frame.subarray(0, frame.length - 1), checked = protectFrame(line);
        this.push(checked === line ? frame : Buffer.concat([checked, Buffer.from("\n")]));
        start = newline + 1;
      }
      this.append(chunk.subarray(start));
      callback();
    } catch (error) { callback(error as Error); }
  }

  override _flush(callback: TransformCallback): void {
    if (this.length) this.push(this.consume());
    callback();
  }
}

export class PrecisionStdioTransport extends StdioServerTransport {
  private readonly source: Readable;
  private readonly precisionInput: PrecisionInput;
  private readonly sourceError: (error: Error) => void;

  private closed = false;
  private readonly writing = new Set<(error: Error) => void>();
  private readonly outputError = (error: Error) => {
    if (!this.closed) this.onerror?.(error);
    void this.close();
  };
  private readonly outputClosed = () => { void this.close(); };

  constructor(source: Readable = process.stdin, private readonly destination: Writable = process.stdout) {
    const input = new PrecisionInput();
    // A single UTF-8 byte can take six bytes as a JSON escape. Keep the SDK
    // allowance for the envelope and metadata in addition to the encoded text.
    super(input, destination, { maxBufferSize: STDIO_DEFAULT_MAX_BUFFER_SIZE + 6 * ATTACHMENT_LIMIT_BYTES });
    this.source = source; this.precisionInput = input;
    this.sourceError = error => input.destroy(error);
  }

  override async start(): Promise<void> {
    await super.start();
    this.destination.on("error", this.outputError);
    this.destination.once("close", this.outputClosed);
    this.source.on("error", this.sourceError);
    this.source.pipe(this.precisionInput);
  }

  // A successful write() return only describes buffering. Wait for the callback
  // so a failed response is associated with its request and never replayed.
  override async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) throw new Error("Ledger output is closed.");
    const frame = serializeMessage(message);
    return new Promise<void>((resolve, reject) => {
      this.writing.add(reject);
      try {
        this.destination.write(frame, error => {
          this.writing.delete(reject);
          if (error) reject(error);
          else resolve();
          // Node can emit the stream error after the write callback.
          if (this.closed && !this.writing.size) setImmediate(() => this.destination.off("error", this.outputError));
        });
      } catch (error) {
        this.writing.delete(reject);
        reject(error);
      }
    });
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.destination.off("close", this.outputClosed);
    if (!this.writing.size || this.destination.closed) this.destination.off("error", this.outputError);
    for (const reject of this.writing) reject(new Error("Output closed before response delivery. Writes may have committed."));
    this.source.unpipe(this.precisionInput);
    if (!this.source.listenerCount("data")) this.source.pause();
    this.source.off("error", this.sourceError);
    await super.close();
    this.precisionInput.destroy();
  }
}
