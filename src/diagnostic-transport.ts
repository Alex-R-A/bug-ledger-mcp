import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { performance } from "node:perf_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
import { diagnosticCandidateLines, diagnosticValidationIssues } from "./diagnostics.js";

const MAX_PENDING = 1024;
const MAX_LABEL = 256;
const MAX_ERROR_TEXT = 8192;
type Metadata = Record<string, string | number>;
type DiagnosticEvent = { event: string; [key: string]: unknown };
type PendingRequest = { info: Metadata; started: number; error?: Error };
const requestContext = new AsyncLocalStorage<PendingRequest | undefined>();

// The SDK clones tool results and strips private metadata before sending them.
// Keep the original exception only in the existing bounded request context.
export function rememberToolError(error: Error): void {
  const current = requestContext.getStore();
  if (current) current.error = error;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function metadata(message: JSONRPCMessage): Metadata {
  const result: Metadata = {};
  // Keep one extra code unit so the diagnostic formatter can mark truncation.
  const bounded = (value: string) => value.slice(0, MAX_LABEL + 1);
  if ("id" in message && message.id !== undefined) {
    result.request_id = typeof message.id === "string" ? bounded(message.id) : message.id;
  }
  if (!("method" in message)) return result;
  result.method = bounded(message.method);
  if (message.method !== "tools/call") return result;
  const params = object(message.params);
  if (typeof params?.name === "string") result.tool = bounded(params.name);
  const args = object(params?.arguments);
  for (const key of ["ledger_id", "bug_id", "list_id", "item_id", "queue_id", "project_id", "actor_id", "attachment_id"]) {
    if (typeof args?.[key] === "string") result[key] = bounded(args[key]);
  }
  return result;
}

// Do not retain arbitrary arguments, structured payloads or content blocks.
function toolError(result: Record<string, unknown>): Record<string, unknown> {
  let structured = object(result.structuredContent);
  if (!structured && Array.isArray(result.content) && result.content.length === 1) {
    const block = object(result.content[0]);
    if (block?.type === "text" && typeof block.text === "string") {
      try {
        const parsed = object(JSON.parse(block.text));
        if (typeof parsed?.code === "string" && typeof parsed.error === "string" && typeof parsed.retry === "string") {
          structured = parsed;
        }
      } catch { /* SDK errors can be plain text. */ }
    }
  }
  const error: Record<string, unknown> = {};
  if (structured) {
    for (const key of ["code", "error", "message", "field", "retry", "ledger_id", "bug_id", "list_id", "item_id", "queue_id", "project_id", "event_id", "current_line_count", "start_line", "end_line"]) {
      const value = structured[key];
      if (typeof value === "string") error[key] = value.slice(0, MAX_ERROR_TEXT);
      else if (typeof value === "number" && Number.isFinite(value)) error[key] = value;
    }
    const candidateLines = diagnosticCandidateLines(structured);
    if (candidateLines !== undefined) error.candidate_lines = candidateLines;
    for (const key of ["expected_revision", "current_revision"]) {
      const value = structured[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) error[key] = value;
    }
  }
  if (error.error === undefined && error.message === undefined && Array.isArray(result.content)) {
    let message = "";
    for (const block of result.content) {
      const text = object(block);
      if (text?.type === "text" && typeof text.text === "string") {
        if (!message) Object.assign(error, sdkValidation(text.text));
        const separator = message ? "\n" : "";
        message += `${separator}${text.text}`.slice(0, MAX_ERROR_TEXT - message.length);
      }
      if (message.length >= MAX_ERROR_TEXT) break;
    }
    if (message) error.message = message;
  }
  return error;
}

function sdkValidation(message: string): Record<string, unknown> {
  const match = /^MCP error -32602: (Input|Output) validation error: /.exec(message);
  if (!match) return {};
  const stage = match[1] === "Input" ? "input" : "output";
  // SDK 1.32 exposes dot paths but drops Zod issue codes. Keep only complete
  // path suffixes and label their origin rather than guessing the missing code.
  const issues = [];
  const bounded = message.slice(0, MAX_ERROR_TEXT);
  const complete = message.length > MAX_ERROR_TEXT ? bounded.slice(0, bounded.lastIndexOf("\n") + 1) : bounded;
  for (const line of complete.split("\n", 10)) {
    const at = line.lastIndexOf(" at ");
    if (at < 0) continue;
    const suffix = line.slice(at + 4);
    if (!/^[A-Za-z_]\w{0,63}(?:\.[A-Za-z_]\w{0,63}|\[\d{1,15}\]){0,7}$/.test(suffix)) continue;
    const path = Array.from(suffix.matchAll(/([A-Za-z_]\w*)|\[(\d+)\]/g), m => m[1] ?? Number(m[2]));
    issues.push({ code: "sdk_validation", path });
  }
  return { code: stage === "input" ? "MCP_INPUT_VALIDATION" : "MCP_OUTPUT_VALIDATION", validation_stage: stage,
    ...(issues.length ? { validation_issues: diagnosticValidationIssues(issues) } : {}) };
}

/** Observe server errors without changing protocol messages or retrying requests. */
export function observeTransport(inner: Transport, record: (event: DiagnosticEvent) => void): Transport {
  const pending = new Map<RequestId, PendingRequest>();
  const emit = (event: string, info: Metadata, error: unknown): void => {
    try { record({ event, ...info, error }); } catch { /* Diagnostics must not alter MCP behavior. */ }
  };
  const elapsedInfo = (entry: PendingRequest): Metadata => {
    const elapsed = performance.now() - entry.started;
    return { ...entry.info, ...(Number.isFinite(elapsed) ? { elapsed_ms: Math.max(0, elapsed) } : {}) };
  };
  const closedWithPending = (): void => {
    let count = 0, oldest: PendingRequest | undefined;
    for (const entry of pending.values()) {
      if (entry.info.method === "tools/call") {
        count++;
        if (!oldest || entry.started < oldest.started) oldest = entry;
      }
    }
    pending.clear();
    if (oldest) emit("transport_closed_with_pending", { ...elapsedInfo(oldest), tracked_pending_count: count }, {
      code: "RESPONSE_COMPLETION_UNKNOWN",
      message: "Connection closed before responses were sent for tracked tool requests. Writes may already have committed.",
    });
  };
  const previous = { onmessage: inner.onmessage, onerror: inner.onerror, onclose: inner.onclose };
  const adapter: Transport = {
    get sessionId() { return inner.sessionId; },
    ...(inner.setProtocolVersion ? { setProtocolVersion: (version: string) => inner.setProtocolVersion!(version) } : {}),
    async start() {
      try { await inner.start(); }
      catch (error) { emit("start_error", {}, error); throw error; }
    },
    async close() {
      try { await inner.close(); closedWithPending(); }
      catch (error) { emit("close_error", {}, error); throw error; }
      finally { pending.clear(); }
    },
    async send(message, options) {
      const id = "id" in message ? message.id : undefined;
      const response = id !== undefined && !("method" in message);
      const entry = response ? pending.get(id) : undefined;
      const info = entry ? elapsedInfo(entry) : metadata(message);
      // Record before send: a delivery failure does not imply a mutation rolled back.
      try {
        if ("error" in message) {
          const probe = info.method === "server/discover" && message.error.code === -32601;
          emit(probe ? "discovery_probe" : "rpc_error", info, {
            code: message.error.code,
            message: message.error.message.slice(0, MAX_ERROR_TEXT),
          });
        } else if ("result" in message) {
          const result = object(message.result);
          if (result?.isError === true) emit("tool_error", info, entry?.error ?? toolError(result));
        }
      } catch { /* Inspection is best effort; always send the original message. */ }
      try { await inner.send(message, options); }
      catch (error) { emit("send_error", entry ? elapsedInfo(entry) : info, error); throw error; }
      finally { if (response) pending.delete(id); }
    },
  };
  inner.onmessage = (message, extra) => {
    let entry: PendingRequest | undefined;
    try {
      if ("id" in message && message.id !== undefined && "method" in message &&
          (typeof message.id !== "string" || message.id.length <= MAX_LABEL)) {
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
        entry = { info: metadata(message), started: performance.now() };
        pending.set(message.id, entry);
      }
    } catch { /* Metadata capture cannot reject a request. */ }
    requestContext.run(entry, () => {
      previous.onmessage?.(message, extra);
      adapter.onmessage?.(message, extra);
    });
  };
  inner.onerror = (error) => {
    emit("transport_error", {}, error);
    previous.onerror?.(error);
    adapter.onerror?.(error);
  };
  inner.onclose = () => {
    closedWithPending();
    previous.onclose?.();
    adapter.onclose?.();
  };
  return adapter;
}
