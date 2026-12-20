import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { observeTransport, rememberToolError } from "../src/diagnostic-transport.js";
import { createDiagnostics } from "../src/diagnostics.js";
import { LedgerError } from "../src/util.js";

class FakeTransport implements Transport {
  sessionId = "session-one";
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];
  setProtocolVersion = vi.fn();
  start = vi.fn(async () => {});
  close = vi.fn(async () => { this.onclose?.(); });
  send = vi.fn(async (_message: JSONRPCMessage, _options?: TransportSendOptions) => {});
}

function request(id: number, args: Record<string, unknown> = { ledger_id: "L-123", bug_id: "B-003" }): JSONRPCMessage {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "report_bug", arguments: args } };
}

function failure(id: number): JSONRPCMessage {
  return {
    jsonrpc: "2.0", id,
    result: { isError: true, content: [], structuredContent: {
      code: "LOCATION_RANGE_INVALID", error: "Requested line is outside the file.",
      field: "location", retry: "after_refresh", current_line_count: 21,
      evidence: "private evidence must not be copied",
    } },
  };
}

beforeEach(() => { vi.spyOn(performance, "now").mockReturnValue(1000); });
afterEach(() => { vi.restoreAllMocks(); });

describe("diagnostic transport", () => {
  it("passes through callbacks, extras, options and original messages, logging errors only", async () => {
    const inner = new FakeTransport();
    const priorMessage = vi.fn();
    const priorClose = vi.fn();
    const priorError = vi.fn();
    inner.onmessage = priorMessage;
    inner.onclose = priorClose;
    inner.onerror = priorError;
    const record = vi.fn();
    const transport = observeTransport(inner, record);
    const onmessage = vi.fn();
    const onclose = vi.fn();
    const onerror = vi.fn();
    transport.onmessage = onmessage;
    transport.onclose = onclose;
    transport.onerror = onerror;
    const incoming = request(5, { ledger_id: "L-123", bug_id: "B-003", evidence: "private evidence" });
    const extra = { requestInfo: { headers: { "x-request": "private" } } };
    inner.onmessage?.(incoming, extra);
    expect(onmessage).toHaveBeenCalledWith(incoming, extra);
    expect(priorMessage).toHaveBeenCalledWith(incoming, extra);
    await transport.start();
    expect(inner.start).toHaveBeenCalledOnce();
    expect(transport.sessionId).toBe("session-one");
    inner.sessionId = "session-two";
    expect(transport.sessionId).toBe("session-two");
    transport.setProtocolVersion?.("2025-11-25");
    expect(inner.setProtocolVersion).toHaveBeenCalledWith("2025-11-25");
    const outgoing = failure(5);
    const options = { relatedRequestId: 5 };
    await transport.send(outgoing, options);
    expect(inner.send.mock.calls[0]?.[0]).toBe(outgoing);
    expect(inner.send.mock.calls[0]?.[1]).toBe(options);
    expect(record).toHaveBeenCalledExactlyOnceWith({
      event: "tool_error", request_id: 5, method: "tools/call", tool: "report_bug",
      ledger_id: "L-123", bug_id: "B-003", elapsed_ms: 0,
      error: { code: "LOCATION_RANGE_INVALID", error: "Requested line is outside the file.",
        field: "location", retry: "after_refresh", current_line_count: 21 },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain("private");
    await transport.send({ jsonrpc: "2.0", id: 6, result: { content: [{ type: "text", text: "private success" }] } });
    expect(record).toHaveBeenCalledTimes(1);
    const error = new Error("transport failed");
    inner.onerror?.(error);
    expect(priorError).toHaveBeenCalledWith(error);
    expect(onerror).toHaveBeenCalledWith(error);
    expect(record).toHaveBeenLastCalledWith({ event: "transport_error", error });
    await transport.close();
    expect(priorClose).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("bounds contexts, clears completed and closed requests, and limits diagnostic text", async () => {
    const inner = new FakeTransport();
    const events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, (event) => events.push(event));
    for (let i = 0; i <= 1024; i++) inner.onmessage?.(request(i));
    await transport.send(failure(0));
    expect(events.at(-1)).not.toHaveProperty("tool");
    await transport.send(failure(1));
    expect(events.at(-1)).toHaveProperty("tool", "report_bug");
    await transport.send(failure(1));
    expect(events.at(-1)).not.toHaveProperty("tool");
    await transport.close();
    await transport.send(failure(2));
    expect(events.at(-1)).not.toHaveProperty("tool");
    inner.onmessage?.({ jsonrpc: "2.0", id: "x".repeat(1000), method: "tools/call", params: { name: "private tool" } });
    await transport.send({ jsonrpc: "2.0", id: "x".repeat(1000), result: {
      isError: true, content: [{ type: "text", text: "a".repeat(20000) }, { type: "image", data: "private", mimeType: "image/png" }],
    } });
    const bounded = events.at(-1)!;
    expect(bounded.request_id).toHaveLength(257);
    expect(bounded).not.toHaveProperty("tool");
    expect((bounded.error as Record<string, string>).message).toHaveLength(8192);
    await transport.send({ jsonrpc: "2.0", id: 20, error: { code: -32602, message: "Invalid request", data: { secret: "private" } } });
    expect(events.at(-1)).toEqual({ event: "rpc_error", request_id: 20, error: { code: -32602, message: "Invalid request" } });
  });

  it("parses complete JSON text errors before filtering and bounding diagnostic fields", async () => {
    const inner = new FakeTransport();
    const record = vi.fn();
    const transport = observeTransport(inner, record);
    const payload = {
      evidence: "DO_NOT_LOG_PRIVATE_EXTRA".repeat(1000),
      code: "LOCATION_RANGE_INVALID", error: "e".repeat(20000), field: "location", retry: "after_refresh",
      current_line_count: 21, start_line: 22, end_line: 23,
      ledger_id: "L-corrupt", bug_id: "B-099", list_id: "L-list", item_id: "I-bad", event_id: 42,
    };
    const response: JSONRPCMessage = {
      jsonrpc: "2.0", id: 7, result: { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] },
    };
    inner.onmessage?.(request(7));
    await transport.send(response);
    expect(record).toHaveBeenCalledExactlyOnceWith({
      event: "tool_error", request_id: 7, method: "tools/call", tool: "report_bug", ledger_id: "L-123", bug_id: "B-003",
      elapsed_ms: 0,
      error: { code: payload.code, error: "e".repeat(8192), field: "location", retry: "after_refresh",
        current_line_count: 21, start_line: 22, end_line: 23,
        ledger_id: "L-corrupt", bug_id: "B-099", list_id: "L-list", item_id: "I-bad", event_id: 42 },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain("DO_NOT_LOG_PRIVATE_EXTRA");
    expect(inner.send.mock.calls[0]?.[0]).toBe(response);
  });

  it.each(["structured", "text"])("retains bounded queue and project IDs through %s failures without copying payloads", async (format) => {
    const lines: Buffer[] = [];
    const log = createDiagnostics({}, { append: (_file, line) => { lines.push(Buffer.from(line)); } });
    const inner = new FakeTransport(), transport = observeTransport(inner, event => log.record(event));
    const queueId = "Q-" + "q".repeat(300), projectId = "P-" + "p".repeat(300);
    const payload = { code: "QUEUE_NOT_FOUND", error: "Queue was not found.", retry: "after_refresh",
      queue_id: queueId, project_id: projectId, private_extra: "DO_NOT_LOG_PRIVATE_ERROR" };
    const response: JSONRPCMessage = { jsonrpc: "2.0", id: 18, result: format === "structured"
      ? { isError: true, content: [], structuredContent: payload }
      : { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] } };
    const original = JSON.stringify(response);
    inner.onmessage?.(request(18, { queue_id: queueId, project_id: projectId,
      title: "DO_NOT_LOG_TITLE", data: { content: "DO_NOT_LOG_CONTENT" }, private_extra: "DO_NOT_LOG_PRIVATE_REQUEST" }));
    await transport.send(response);
    expect(inner.send.mock.calls[0]?.[0]).toBe(response);
    expect(JSON.stringify(response)).toBe(original);
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(lines[0].toString())).toMatchObject({ queue_id: queueId.slice(0, 256) + "[truncated]", project_id: projectId.slice(0, 256) + "[truncated]", truncated: true,
      error: { code: "QUEUE_NOT_FOUND", queue_id: queueId.slice(0, 256) + "[truncated]", project_id: projectId.slice(0, 256) + "[truncated]" } });
    expect(lines[0].toString()).not.toContain("DO_NOT_LOG");
    inner.onmessage?.(request(19, { queue_id: 42, project_id: { value: "DO_NOT_LOG_OBJECT" } }));
    await transport.send(failure(19));
    const missingIds = JSON.parse(lines[1].toString());
    expect(missingIds).not.toHaveProperty("queue_id"); expect(missingIds).not.toHaveProperty("project_id");
    expect(missingIds.error).not.toHaveProperty("queue_id"); expect(missingIds.error).not.toHaveProperty("project_id");
    inner.onmessage?.(request(20, { queue_id: queueId, project_id: projectId }));
    await transport.send({ jsonrpc: "2.0", id: 20, result: { content: [] } });
    expect(lines).toHaveLength(2);
  });

  it("retains candidate lines through the transport and diagnostic writer for a JSON text LedgerError", async () => {
    const lines: Buffer[] = [];
    const log = createDiagnostics({ schema_version: 16 }, {
      now: () => new Date("2026-10-27T12:00:00.000Z"), append: (_file, line) => { lines.push(Buffer.from(line)); },
    });
    const inner = new FakeTransport(), transport = observeTransport(inner, event => log.record(event));
    const payload = new LedgerError("Snippet matched two locations.", {
      code: "LOCATION_SNIPPET_AMBIGUOUS", field: "location.snippet", retry: "after_refresh",
      extra: { candidate_lines: [12, 34], evidence: "DO_NOT_LOG_EVIDENCE" },
    }).toPayload();
    const response: JSONRPCMessage = { jsonrpc: "2.0", id: 19,
      result: { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] } };
    const original = JSON.stringify(response);
    inner.onmessage?.(request(19, { ledger_id: "L-fixture", snippet: "DO_NOT_LOG_SNIPPET" }));
    await transport.send(response);
    expect(inner.send.mock.calls[0]?.[0]).toBe(response);
    expect(JSON.stringify(response)).toBe(original);
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(lines[0].toString())).toMatchObject({ request_id: 19, tool: "report_bug", ledger_id: "L-fixture",
      error: { code: "LOCATION_SNIPPET_AMBIGUOUS", message: "Snippet matched two locations.",
        field: "location.snippet", retry: "after_refresh", candidate_lines: [12, 34] } });
    expect(lines[0].toString()).not.toContain("DO_NOT_LOG");
  });

  it("sanitizes structured candidate arrays without invoking their hooks or changing messages", async () => {
    const lines: Buffer[] = [], events: Record<string, unknown>[] = [];
    const log = createDiagnostics({}, { append: (_file, line) => { lines.push(Buffer.from(line)); } });
    const inner = new FakeTransport(), transport = observeTransport(inner, event => { events.push(event); log.record(event); });
    const hook = vi.fn(() => { throw new Error("must not invoke array hooks"); });
    const candidates: unknown[] = [3, "DO_NOT_LOG_PRIVATE", 0, -1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, 7, Number.MAX_SAFE_INTEGER, 10, 99];
    Object.defineProperty(candidates, "toJSON", { value: hook });
    Object.defineProperty(candidates, Symbol.iterator, { value: hook });
    const response: JSONRPCMessage = { jsonrpc: "2.0", id: 20, result: { isError: true, content: [], structuredContent: {
      code: "LOCATION_SNIPPET_AMBIGUOUS", error: "kept", retry: "after_refresh", candidate_lines: candidates,
      evidence: "DO_NOT_LOG_PRIVATE",
    } } };
    await expect(transport.send(response)).resolves.toBeUndefined();
    expect(inner.send.mock.calls[0]?.[0]).toBe(response);
    expect(hook).not.toHaveBeenCalled();
    const error = events[0].error as { candidate_lines: number[] };
    expect(error.candidate_lines).toEqual([3, 7, Number.MAX_SAFE_INTEGER, 10]);
    expect(error.candidate_lines).not.toBe(candidates);
    candidates[0] = 1000;
    expect(error.candidate_lines[0]).toBe(3);
    expect(JSON.parse(lines[0].toString()).error.candidate_lines).toEqual([3, 7, Number.MAX_SAFE_INTEGER, 10]);
    expect(lines[0].toString()).not.toContain("DO_NOT_LOG");
  });

  it("keeps normal error metadata when candidate getters or proxies are unusable", async () => {
    const lines: Buffer[] = [];
    const log = createDiagnostics({}, { append: (_file, line) => { lines.push(Buffer.from(line)); } });
    const inner = new FakeTransport(), transport = observeTransport(inner, event => log.record(event));
    const revoked = Proxy.revocable([], {}); revoked.revoke();
    const errors = [
      { code: "LOCATION_SNIPPET_AMBIGUOUS", error: "kept", retry: "after_refresh", candidate_lines: revoked.proxy },
      { code: "LOCATION_SNIPPET_AMBIGUOUS", error: "kept", retry: "after_refresh", get candidate_lines() { throw new Error("unavailable"); } },
      { code: "LOCATION_SNIPPET_AMBIGUOUS", error: "kept", retry: "after_refresh", candidate_lines: new Proxy([4, 5], {
        get(target, key, receiver) { if (key === "0") throw new Error("unavailable"); return Reflect.get(target, key, receiver); },
      }) },
    ];
    for (const [id, error] of errors.entries()) {
      const response: JSONRPCMessage = { jsonrpc: "2.0", id, result: { isError: true, content: [], structuredContent: error } };
      await expect(transport.send(response)).resolves.toBeUndefined();
      expect(inner.send.mock.calls[id]?.[0]).toBe(response);
    }
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0].toString()).error).toEqual({ code: "LOCATION_SNIPPET_AMBIGUOUS", message: "kept", retry: "after_refresh" });
    expect(JSON.parse(lines[1].toString()).error).toEqual({ code: "LOCATION_SNIPPET_AMBIGUOUS", message: "kept", retry: "after_refresh" });
    expect(JSON.parse(lines[2].toString()).error.candidate_lines).toEqual([5]);
  });

  it.each(["SDK validation failed", "{invalid JSON", "null", "[]", '{"message":"SDK error"}'])(
    "preserves readable non-Ledger text errors: %s", async (text) => {
      const inner = new FakeTransport();
      const record = vi.fn();
      const transport = observeTransport(inner, record);
      await transport.send({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } });
      expect(record).toHaveBeenCalledExactlyOnceWith({ event: "tool_error", request_id: 1, error: { message: text } });
    },
  );

  it("preserves start, send and close errors even when the diagnostic sink throws", async () => {
    for (const method of ["start", "send", "close"] as const) {
      const inner = new FakeTransport();
      const error = new Error(`${method} failed`);
      inner[method].mockRejectedValue(error);
      const record = vi.fn((_event: Record<string, unknown>) => { throw new Error("diagnostics unavailable"); });
      const transport = observeTransport(inner, record);
      const operation = method === "send" ? transport.send(failure(1)) : transport[method]();
      await expect(operation).rejects.toBe(error);
      expect(record.mock.calls.at(-1)?.[0]).toMatchObject({ event: `${method}_error`, error });
    }
  });

  it("keeps overlapping failed requests separate and includes safe labels, revisions and send time", async () => {
    const inner = new FakeTransport(), events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, event => events.push(event));
    inner.onmessage?.(request(1, { actor_id: "finder", attachment_id: "A-evidence", evidence: "DO_NOT_LOG_BODY" }));
    vi.mocked(performance.now).mockReturnValue(1010);
    inner.onmessage?.(request(2));
    vi.mocked(performance.now).mockReturnValue(1020);
    await transport.send(failure(2));
    vi.mocked(performance.now).mockReturnValue(1030);
    const conflict: JSONRPCMessage = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [], structuredContent: {
      code: "REVISION_CONFLICT", error: "refresh", retry: "after_refresh", expected_revision: 2, current_revision: 3,
      evidence: "DO_NOT_LOG_BODY",
    } } };
    await transport.send(conflict);
    expect(events).toMatchObject([
      { request_id: 2, elapsed_ms: 10 },
      { request_id: 1, elapsed_ms: 30, actor_id: "finder", attachment_id: "A-evidence", error: { expected_revision: 2, current_revision: 3 } },
    ]);
    expect(JSON.stringify(events)).not.toContain("DO_NOT_LOG_BODY");
    inner.onmessage?.(request(3));
    const failureToSend = new Error("delivery failed");
    inner.send.mockImplementationOnce(async () => { vi.mocked(performance.now).mockReturnValue(1040); throw failureToSend; });
    await expect(transport.send({ jsonrpc: "2.0", id: 3, result: { content: [] } })).rejects.toBe(failureToSend);
    expect(events.at(-1)).toMatchObject({ event: "send_error", request_id: 3, elapsed_ms: 10, error: failureToSend });
    await transport.close();
    expect(events.filter(event => event.event === "transport_closed_with_pending")).toEqual([]);
  });

  it("reports one bounded uncertain close for tracked tool requests, including cancelled requests", async () => {
    const inner = new FakeTransport(), events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, event => events.push(event));
    inner.onmessage?.({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    for (let id = 1; id <= 1025; id++) inner.onmessage?.(request(id));
    inner.onmessage?.({ jsonrpc: "2.0", id: "x".repeat(1000), method: "tools/call", params: { name: "ignored" } });
    inner.onmessage?.({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    vi.mocked(performance.now).mockReturnValue(1050);
    inner.onclose?.(); inner.onclose?.(); await transport.close();
    expect(events).toEqual([expect.objectContaining({ event: "transport_closed_with_pending", tracked_pending_count: 1024,
      request_id: 2, tool: "report_bug", elapsed_ms: 50, error: expect.objectContaining({ code: "RESPONSE_COMPLETION_UNKNOWN" }) })]);
    expect(JSON.stringify(events)).not.toContain("ignored");
    await transport.send(failure(2));
    expect(events.at(-1)).not.toHaveProperty("tool");
    const idle = new FakeTransport(), idleLog = vi.fn(), idleTransport = observeTransport(idle, idleLog);
    idle.onmessage?.({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await idleTransport.close(); expect(idleLog).not.toHaveBeenCalled();
    const badSink = new FakeTransport(), badTransport = observeTransport(badSink, () => { throw new Error("sink failed"); });
    badSink.onmessage?.(request(4)); await expect(badTransport.close()).resolves.toBeUndefined();
  });

  it("separates unsupported discovery probes from other RPC errors and retains bounded SDK paths", async () => {
    const inner = new FakeTransport(), events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, event => events.push(event));
    for (const [method, code] of [["server/discover", -32601], ["server/discover", -32602], ["other", -32601]] as const) {
      inner.onmessage?.({ jsonrpc: "2.0", method, id: 12 });
      await transport.send({ jsonrpc: "2.0", id: 12, error: { code, message: "example" } });
    }
    expect(events.map(event => event.event)).toEqual(["discovery_probe", "rpc_error", "rpc_error"]);
    const text = "MCP error -32602: Input validation error: Invalid arguments for tool example: bad at items[2].content\nbad at a/b\nbad at fields[4]";
    await transport.send({ jsonrpc: "2.0", id: 13, result: { isError: true, content: [{ type: "text", text }] } });
    expect(events.at(-1)?.error).toMatchObject({ validation_issues: [
      { code: "sdk_validation", path: ["items", 2, "content"] }, { code: "sdk_validation", path: ["fields", 4] },
    ] });
  });

  it("classifies malformed and oversized SDK validation text while retaining its bounded fallback", async () => {
    const inner = new FakeTransport(), events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, event => events.push(event));
    for (const suffix of ["{invalid", "null", "[]", '"not issues"', "x".repeat(70000)]) {
      const text = `MCP error -32602: Input validation error: Invalid arguments for tool example: ${suffix}`;
      const response: JSONRPCMessage = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text }] } };
      await transport.send(response);
      expect(inner.send.mock.calls.at(-1)?.[0]).toBe(response);
      expect(events.at(-1)?.error).toMatchObject({ code: "MCP_INPUT_VALIDATION", validation_stage: "input", message: text.slice(0, 8192) });
      if (suffix !== "[]") expect(events.at(-1)?.error).not.toHaveProperty("validation_issues");
    }
  });

  it("isolates original stacks for overlapping SDK failures without changing public results or logging twice", async () => {
    const [clientTransport, inner] = InMemoryTransport.createLinkedPair();
    const lines: Buffer[] = [], events: Record<string, unknown>[] = [];
    const log = createDiagnostics({}, { append: (_file, line) => { lines.push(Buffer.from(line)); } });
    const transport = observeTransport(inner, event => { events.push(event); log.record(event); });
    const server = new McpServer({ name: "diagnostic-test", version: "1" }), client = new Client({ name: "diagnostic-client", version: "1" });
    const first = Object.assign(new Error("first unexpected failure"), { private_extra: "DO_NOT_LOG_EXTRA" });
    const second = new TypeError("second unexpected failure");
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    server.registerTool("first", { inputSchema: z.strictObject({ token: z.string() }) }, async () => {
      entered(); await gate; rememberToolError(first); throw first;
    });
    server.registerTool("second", {}, async () => { await Promise.resolve(); rememberToolError(second); throw second; });
    try {
      await server.connect(transport); await client.connect(clientTransport);
      const firstCall = client.callTool({ name: "first", arguments: { token: "DO_NOT_LOG_ARGUMENT" } });
      await ready;
      expect(await client.callTool({ name: "second" })).toEqual({ isError: true, content: [{ type: "text", text: second.message }] });
      release();
      expect(await firstCall).toEqual({ isError: true, content: [{ type: "text", text: first.message }] });
      expect(events).toHaveLength(2);
      expect(events.map(event => event.tool)).toEqual(["second", "first"]);
      expect(events[0].error).toBe(second); expect(events[1].error).toBe(first);
      const rows = lines.map(line => JSON.parse(line.toString()));
      expect(rows[0].error).toMatchObject({ name: "TypeError", message: second.message, stack: second.stack });
      expect(rows[1].error).toMatchObject({ name: "Error", message: first.message, stack: first.stack });
      expect(lines.map(line => line.toString()).join("")).not.toContain("DO_NOT_LOG");
    } finally { release(); await client.close(); await server.close(); }
  });

  it("does not inherit a tracked exception context into a nested untracked request", async () => {
    const inner = new FakeTransport(), events: Record<string, unknown>[] = [];
    const transport = observeTransport(inner, event => events.push(event));
    const tracked = new Error("tracked"), untracked = new Error("must not replace tracked");
    transport.onmessage = message => {
      if ("id" in message && message.id === 1) {
        rememberToolError(tracked);
        inner.onmessage?.({ jsonrpc: "2.0", id: "x".repeat(1000), method: "tools/call", params: { name: "untracked" } });
      } else rememberToolError(untracked);
    };
    inner.onmessage?.(request(1));
    await transport.send(failure(1));
    expect(events).toHaveLength(1); expect(events[0].error).toBe(tracked);
  });

  it("captures real SDK input, output, unexpected and domain errors without retrying mutations", async () => {
    const [clientTransport, innerServerTransport] = InMemoryTransport.createLinkedPair();
    const events: Record<string, unknown>[] = [];
    const transport = observeTransport(innerServerTransport, (event) => events.push(event));
    const server = new McpServer({ name: "diagnostic-test", version: "1" });
    const client = new Client({ name: "diagnostic-client", version: "1" });
    let mutations = 0;
    server.registerTool("input", { inputSchema: z.strictObject({ count: z.number() }) }, () => {
      mutations += 1;
      return { content: [] };
    });
    server.registerTool("output", { outputSchema: z.strictObject({ count: z.number() }) }, () => {
      mutations += 1;
      return { content: [], structuredContent: { count: "bad output" } };
    });
    server.registerTool("unexpected", {}, () => { throw new Error("unexpected handler failure"); });
    const domainPayload = {
      code: "LOCATION_RANGE_INVALID", error: "Out of range", field: "location", retry: "after_refresh", current_line_count: 21,
    };
    const domainResult = { isError: true, content: [{ type: "text" as const, text: JSON.stringify(domainPayload) }] };
    let domainCalls = 0;
    server.registerTool("domain", { outputSchema: z.strictObject({ count: z.number() }) }, () => {
      domainCalls += 1;
      return domainResult;
    });
    try {
      await server.connect(transport);
      await client.connect(clientTransport);
      await client.listTools();
      const invalidInput = await client.callTool({ name: "input", arguments: { count: "bad input" } });
      expect(invalidInput.isError).toBe(true);
      expect(mutations).toBe(0);
      const invalidOutput = await client.callTool({ name: "output" });
      expect(invalidOutput.isError).toBe(true);
      expect(mutations).toBe(1);
      const unexpected = await client.callTool({ name: "unexpected" });
      expect(unexpected.isError).toBe(true);
      const domain = await client.callTool({ name: "domain" });
      expect(domain).toEqual(domainResult);
      expect(events).toHaveLength(4);
      expect(events.map((event) => [event.event, event.tool])).toEqual([
        ["tool_error", "input"], ["tool_error", "output"],
        ["tool_error", "unexpected"], ["tool_error", "domain"],
      ]);
      expect(events[0]?.error).toEqual({ code: "MCP_INPUT_VALIDATION", validation_stage: "input",
        validation_issues: [{ code: "sdk_validation", path: ["count"] }],
        message: expect.stringMatching(/Input validation error[\s\S]*expected number, received string at count/) });
      expect(events[1]?.error).toEqual({ code: "MCP_OUTPUT_VALIDATION", validation_stage: "output",
        validation_issues: [{ code: "sdk_validation", path: ["count"] }],
        message: expect.stringMatching(/Output validation error[\s\S]*expected number, received string at count/) });
      expect(events[2]?.error).toEqual({ message: "unexpected handler failure" });
      expect(events[3]?.error).toEqual(domainPayload);
      expect(mutations).toBe(1);
      expect(domainCalls).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
