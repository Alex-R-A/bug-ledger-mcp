import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { detectDrift, getCurrentFileHash, SOURCE_FILE_LIMIT_BYTES, validateAndCapture, type CapturedLocation } from "../src/locations.js";
import * as nativeCapture from "../src/native-capture.js";

let work: string, project: string, source: string, anchor: CapturedLocation;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "ledger-location-file-identity-")));
  project = join(work, "project"); mkdirSync(project);
  source = join(project, "source.ts");
  writeFileSync(source, "original source\n");
  anchor = validateAndCapture(project, { path: "source.ts", start_line: 1 });
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  rmSync(work, { recursive: true, force: true });
});

const readers = ["capture", "drift", "hash"] as const;
type Reader = typeof readers[number];
function read(reader: Reader) {
  if (reader === "capture") return validateAndCapture(project, { path: "source.ts", start_line: 1 });
  if (reader === "drift") return detectDrift(project, anchor);
  return getCurrentFileHash(project, "source.ts");
}
function expectUnavailable(reader: Reader, code = "LOCATION_CHANGED_DURING_CAPTURE") {
  if (reader === "capture") expect(() => read(reader)).toThrowError(expect.objectContaining({ code }));
  else expect(read(reader)).toBe(reader === "drift" ? "unavailable" : null);
}

describe("validated source descriptor identity", () => {
  it.each(readers)("rejects a mismatched expected inode before the %s read without reading its bytes", reader => {
    const stat = fs.statSync;
    let changed = false;
    vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      const result = Reflect.apply(stat, fs, args);
      if (args[0] === source && !changed && result !== undefined) {
        changed = true;
        if (typeof result.ino === "bigint") result.ino += 1n;
        else result.ino += 1;
      }
      return result;
    }) as typeof fs.statSync);
    const body = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    expectUnavailable(reader);
    expect(changed).toBe(true);
    expect(body).not.toHaveBeenCalled();
  });

  it.each(readers)("reports disappearance during pathname validation before the %s read", reader => {
    const stat = fs.statSync;
    const failure = Object.assign(new Error("fixture source disappeared"), { code: "ENOENT" });
    let failures = 0;
    vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === source) { failures++; throw failure; }
      return Reflect.apply(stat, fs, args);
    }) as typeof fs.statSync);
    const body = vi.spyOn(fs, "readSync"); syncBuiltinESMExports();
    expectUnavailable(reader);
    expect(failures).toBe(1);
    expect(body).not.toHaveBeenCalled();
  });

  it.each(readers)("reports a kernel-constrained open refusal before the %s read", reader => {
    const open = vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation(() => {
      throw Object.assign(new Error("fixture constrained-open refusal"), { code: "NATIVE_CAPTURE_CHANGED" });
    });
    const body = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    expectUnavailable(reader);
    expect(open).toHaveBeenCalledOnce();
    expect(body).not.toHaveBeenCalled();
  });

  it.each(readers)("reads and closes the validated descriptor during the %s read", reader => {
    const open = nativeCapture.openCapturedSource, fstat = fs.fstatSync;
    let descriptor: number | undefined;
    vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation((...args) => {
      const fd = open(...args);
      descriptor = fd;
      return fd;
    });
    const body = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    const result = read(reader);
    if (reader === "capture") expect(result).toEqual(anchor);
    else expect(result).toBe(reader === "drift" ? "unchanged" : anchor.file_hash);
    expect(descriptor).toBeTypeOf("number");
    expect(body).toHaveBeenCalledWith(descriptor, expect.any(Buffer), expect.any(Number), expect.any(Number), expect.any(Number));
    expect(() => fstat(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
  });

  it.each(readers)("checks growth after pathname validation and before the %s body read", reader => {
    const stat = fs.statSync;
    let grew = false;
    vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      const result = Reflect.apply(stat, fs, args);
      if (args[0] === source && !grew) {
        grew = true;
        truncateSync(source, SOURCE_FILE_LIMIT_BYTES + 1);
      }
      return result;
    }) as typeof fs.statSync);
    const body = vi.spyOn(fs, "readSync");
    syncBuiltinESMExports();
    expectUnavailable(reader, "LOCATION_SOURCE_TOO_LARGE");
    expect(grew).toBe(true);
    expect(body).not.toHaveBeenCalled();
  });
});

describe("source descriptor cleanup", () => {
  it.each(readers.flatMap(reader => (["fstat", "read"] as const).map(failure => ({ reader, failure }))))(
    "closes the opened descriptor after a $failure failure during $reader", ({ reader, failure }) => {
      const open = nativeCapture.openCapturedSource, fstat = fs.fstatSync, body = fs.readSync;
      const injected = Object.assign(new Error(`fixture ${failure} failed`), { code: "EIO" });
      let descriptor: number | undefined, failures = 0;
      vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation((...args) => {
        const fd = open(...args);
        descriptor = fd;
        return fd;
      });
      vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
        if (failure === "fstat" && args[0] === descriptor) { failures++; throw injected; }
        return Reflect.apply(fstat, fs, args);
      }) as typeof fs.fstatSync);
      vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
        if (failure === "read" && args[0] === descriptor) { failures++; throw injected; }
        return Reflect.apply(body, fs, args);
      }) as typeof fs.readSync);
      syncBuiltinESMExports();
      if (reader === "capture") expect(() => read(reader)).toThrow(injected);
      else expect(read(reader)).toBe(reader === "drift" ? "unavailable" : null);
      expect(descriptor).toBeTypeOf("number");
      expect(failures).toBe(1);
      expect(() => fstat(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
    },
  );
});

describe("bounded descriptor reads", () => {
  it.each(readers)("rejects same-inode modification between partial reads during %s", reader => {
    writeFileSync(source, "OLD1OLD2\n");
    const open = nativeCapture.openCapturedSource, body = fs.readSync, stat = fs.statSync(source);
    let descriptor: number | undefined, rewrote = false;
    vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation((...args) => {
      descriptor = open(...args);
      return descriptor;
    });
    vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      if (fd !== descriptor || rewrote) return body(fd, buffer, offset, length, position);
      const count = body(fd, buffer, offset, 4, position);
      expect(count).toBe(4);
      writeFileSync(source, "NEW1NEW2\n");
      utimesSync(source, stat.atime, new Date(stat.mtimeMs + 10000));
      expect(fs.statSync(source).ino).toBe(stat.ino);
      rewrote = true;
      return count;
    }) as typeof fs.readSync);
    syncBuiltinESMExports();
    expectUnavailable(reader);
    expect(rewrote).toBe(true);
    expect(() => fs.fstatSync(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
  });

  it.each(readers)("caps growth after descriptor fstat during the %s read and closes the descriptor", reader => {
    const open = nativeCapture.openCapturedSource, fstat = fs.fstatSync, body = fs.readSync;
    let descriptor: number | undefined, growths = 0, consumed = 0;
    const requests: { length: number; position: number }[] = [];
    vi.spyOn(nativeCapture, "openCapturedSource").mockImplementation((...args) => {
      descriptor = open(...args);
      return descriptor;
    });
    vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const result = Reflect.apply(fstat, fs, args);
      if (args[0] === descriptor && growths === 0) {
        growths++;
        truncateSync(source, SOURCE_FILE_LIMIT_BYTES + 64 * 1024);
      }
      return result;
    }) as typeof fs.fstatSync);
    vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      const count = body(fd, buffer, offset, length, position);
      if (fd === descriptor) { consumed += count; requests.push({ length, position }); }
      return count;
    }) as typeof fs.readSync);
    syncBuiltinESMExports();

    expectUnavailable(reader, "LOCATION_SOURCE_TOO_LARGE");
    expect(growths).toBe(1);
    expect(requests.length).toBeGreaterThan(0);
    expect(consumed).toBe(SOURCE_FILE_LIMIT_BYTES + 1);
    expect(requests.every(request => request.position + request.length <= SOURCE_FILE_LIMIT_BYTES + 1)).toBe(true);
    expect(descriptor).toBeTypeOf("number");
    expect(() => fstat(descriptor!)).toThrowError(expect.objectContaining({ code: "EBADF" }));
  });

  it.each(["", "x", "short\nsource\n"])("handles EOF for %j without a maximum-sized allocation", content => {
    writeFileSync(source, content);
    const allocations = vi.spyOn(Buffer, "allocUnsafe");
    const captured = validateAndCapture(project, { path: "source.ts", start_line: 1 });
    expect(captured.file_hash).toBe(createHash("sha256").update(content).digest("hex"));
    expect(captured.excerpt).toBe(content.split("\n")[0]);
    expect(allocations).toHaveBeenCalled();
    expect(Math.max(...allocations.mock.calls.map(([size]) => size))).toBeLessThanOrEqual(Buffer.byteLength(content) + 1);
  });

  it("continues partial reads and decodes UTF-8 only after assembling all bytes", () => {
    const content = "a\u00e9\u{1f642}\nlast\n";
    writeFileSync(source, content);
    const body = fs.readSync;
    let calls = 0;
    vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      calls++;
      return body(fd, buffer, offset, Math.min(length, 2), position);
    }) as typeof fs.readSync);
    syncBuiltinESMExports();
    const captured = validateAndCapture(project, { path: "source.ts", start_line: 1 });
    expect(captured.excerpt).toBe("a\u00e9\u{1f642}");
    expect(captured.file_hash).toBe(createHash("sha256").update(content).digest("hex"));
    expect(calls).toBeGreaterThanOrEqual(Math.ceil(Buffer.byteLength(content) / 2) + 1);
  });

  it("rejects a file that shrinks after the initial descriptor stat", () => {
    const fstat = fs.fstatSync;
    let shrinks = 0;
    vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const result = Reflect.apply(fstat, fs, args);
      if (shrinks === 0) { shrinks++; writeFileSync(source, "short\n"); }
      return result;
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    expectUnavailable("capture");
    expect(shrinks).toBe(1);
  });

  it("rejects a file that grows within the byte limit after the initial descriptor stat", () => {
    const content = `updated\n${"x".repeat(150_000)}\n`;
    const fstat = fs.fstatSync;
    let growths = 0;
    vi.spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const result = Reflect.apply(fstat, fs, args);
      if (growths === 0) { growths++; writeFileSync(source, content); }
      return result;
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    expectUnavailable("capture");
    expect(growths).toBe(1);
  });

  it("accepts exactly the byte limit and confirms EOF without consuming an overflow byte", () => {
    const content = Buffer.alloc(SOURCE_FILE_LIMIT_BYTES, 0x61);
    content.write("anchor\n");
    writeFileSync(source, content);
    const body = fs.readSync;
    let consumed = 0, eofReads = 0;
    vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
      const count = Reflect.apply(body, fs, args);
      consumed += count;
      if (count === 0) eofReads++;
      return count;
    }) as typeof fs.readSync);
    syncBuiltinESMExports();
    const captured = validateAndCapture(project, { path: "source.ts", start_line: 1 });
    expect(captured.excerpt).toBe("anchor");
    expect(captured.file_hash).toBe(createHash("sha256").update(content).digest("hex"));
    expect(consumed).toBe(SOURCE_FILE_LIMIT_BYTES);
    expect(eofReads).toBe(1);
  });
});
