import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs, { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAndCapture } from "../src/locations.js";

interface NativeCapture {
  openSource(root: string, path: string, dev: bigint, ino: bigint): number;
}

let native: NativeCapture;
let root: string;
beforeAll(() => {
  native = createRequire(import.meta.url)(fileURLToPath(new URL("../dist/native-capture.node", import.meta.url))) as NativeCapture;
});
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ledger-native-capture-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/source.ts"), "first\nsecond\n");
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  vi.doUnmock("node:module"); vi.resetModules();
  rmSync(root, { recursive: true, force: true });
});

function nativeOpen(path = "src/source.ts", dev?: bigint, ino?: bigint): number {
  const expected = statSync(root, { bigint: true });
  return native.openSource(root, path, dev ?? expected.dev, ino ?? expected.ino);
}

describe("native constrained source open", () => {
  it("opens a nested static file with its original identity", () => {
    const expected = statSync(join(root, "src/source.ts"), { bigint: true });
    const fd = nativeOpen();
    try {
      const opened = fstatSync(fd, { bigint: true });
      expect(opened.dev).toBe(expected.dev);
      expect(opened.ino).toBe(expected.ino);
      expect(readFileSync(fd, "utf8")).toBe("first\nsecond\n");
    } finally { closeSync(fd); }
    expect(() => fstatSync(fd)).toThrowError(expect.objectContaining({ code: "EBADF" }));
  });

  it.each(["", "/source.ts", "../source.ts", "src/../source.ts", "./src/source.ts", "src//source.ts", "src/", "src/source.ts\0ignored"])(
    "rejects invalid relative argument %j", path => {
      expect(() => nativeOpen(path)).toThrowError(expect.objectContaining({ code: "NATIVE_CAPTURE_ARGUMENT" }));
    },
  );

  it("rejects NUL and relative roots without opening a file", () => {
    const expected = statSync(root, { bigint: true });
    for (const invalid of [root + "\0ignored", "relative-root"]) {
      expect(() => native.openSource(invalid, "src/source.ts", expected.dev, expected.ino))
        .toThrowError(expect.objectContaining({ code: "NATIVE_CAPTURE_ARGUMENT" }));
    }
  });

  it.each([-1n, 1n << 64n])("rejects an unrepresentable root identity %s", value => {
    expect(() => nativeOpen("src/source.ts", value)).toThrowError(expect.objectContaining({ code: "NATIVE_CAPTURE_ARGUMENT" }));
  });

  it("rejects a mocked root identity mismatch", () => {
    const expected = statSync(root, { bigint: true });
    expect(() => nativeOpen("src/source.ts", expected.dev, expected.ino + 1n))
      .toThrowError(expect.objectContaining({ code: "NATIVE_CAPTURE_CHANGED" }));
  });

  it("rejects a static internal symlink before any body read", () => {
    symlinkSync("source.ts", join(root, "src/alias.ts"));
    expect(() => nativeOpen("src/alias.ts")).toThrowError(expect.objectContaining({ code: "NATIVE_CAPTURE_CHANGED" }));
  });

  it("releases native descriptors after success, root mismatch and missing-file failure", () => {
    const fixture = join(root, "src/source.ts");
    const probe = openSync(fixture, "r"); closeSync(probe);
    const expected = statSync(root, { bigint: true });
    for (let attempt = 0; attempt < 32; attempt++) {
      const fd = nativeOpen(); closeSync(fd);
      expect(() => nativeOpen("src/source.ts", expected.dev, expected.ino + 1n)).toThrow();
      expect(() => nativeOpen("src/missing.ts")).toThrow();
      const available = openSync(fixture, "r"); closeSync(available);
      expect(available).toBe(probe);
    }
  });
});

describe("capture integration", () => {
  it("canonicalizes internal file and directory aliases before the constrained open", () => {
    symlinkSync("source.ts", join(root, "src/alias.ts"));
    symlinkSync("src", join(root, "alias-dir"));
    const original = validateAndCapture(root, { path: "src/source.ts", start_line: 1 });
    expect(validateAndCapture(root, { path: "src/alias.ts", start_line: 1 })).toEqual(original);
    expect(validateAndCapture(root, { path: "alias-dir/source.ts", start_line: 1 })).toEqual(original);
  });

  it("keeps ordinary writes and fresh capture hashes working", () => {
    const original = validateAndCapture(root, { path: "src/source.ts", start_line: 1 });
    writeFileSync(join(root, "src/source.ts"), "updated\nsecond\n");
    const updated = validateAndCapture(root, { path: "src/source.ts", start_line: 1 });
    expect(updated.excerpt).toBe("updated");
    expect(updated.file_hash).not.toBe(original.file_hash);
  });

  it("rejects a mocked root identity mismatch before reading bytes", () => {
    const stat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      const result = Reflect.apply(stat, fs, args);
      if (args[0] === root && result !== undefined && typeof result.ino === "bigint") result.ino += 1n;
      return result;
    }) as typeof fs.statSync);
    const body = vi.spyOn(fs, "readSync"); syncBuiltinESMExports();
    expect(() => validateAndCapture(root, { path: "src/source.ts", start_line: 1 }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CHANGED_DURING_CAPTURE" }));
    expect(body).not.toHaveBeenCalled();
  });

  it("retains structured missing-file and invalid-path errors", () => {
    expect(() => validateAndCapture(root, { path: "missing.ts", start_line: 1 }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_FILE_MISSING" }));
    expect(() => validateAndCapture(root, { path: "src/source.ts\0ignored", start_line: 1 }))
      .toThrowError(expect.objectContaining({ code: "LOCATION_PATH_INVALID" }));
  });
});

describe("native helper availability", () => {
  it("loads lazily and reports a missing helper without building it", async () => {
    const cause = new Error("fixture helper unavailable");
    const load = vi.fn(() => { throw cause; });
    vi.doMock("node:module", () => ({ createRequire: () => load }));
    const wrapper = await import("../src/native-capture.js");
    expect(load).not.toHaveBeenCalled();
    expect(() => wrapper.openCapturedSource(root, "src/source.ts", 0n, 0n))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CAPTURE_UNAVAILABLE", retry: "manual_decision", cause,
        message: expect.stringContaining("bug-ledger-mcp build-native") as string }));
    expect(load).toHaveBeenCalledOnce();
  });

  it("reports unsupported kernels without a pathname fallback", async () => {
    const open = vi.fn(() => { throw Object.assign(new Error("fixture unsupported kernel"), { code: "NATIVE_CAPTURE_UNSUPPORTED" }); });
    vi.doMock("node:module", () => ({ createRequire: () => () => ({ openSource: open }) }));
    const wrapper = await import("../src/native-capture.js");
    expect(() => wrapper.openCapturedSource(root, "src/source.ts", 0n, 0n))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CAPTURE_UNSUPPORTED", retry: "manual_decision" }));
    expect(open).toHaveBeenCalledOnce();
  });

  it("returns a structured native I/O error with its diagnostic cause", async () => {
    const cause = Object.assign(new Error("Cannot open capture root: Too many open files"), { code: "NATIVE_CAPTURE_IO" });
    vi.doMock("node:module", () => ({ createRequire: () => () => ({ openSource: () => { throw cause; } }) }));
    const wrapper = await import("../src/native-capture.js");
    expect(() => wrapper.openCapturedSource(root, "src/source.ts", 0n, 0n))
      .toThrowError(expect.objectContaining({ code: "LOCATION_CAPTURE_IO", retry: "manual_decision", cause }));
  });

  it("keeps an existing build artifact when the compiler is unavailable", () => {
    const artifact = join(root, "native-capture.node");
    writeFileSync(artifact, "existing fixture artifact");
    const script = fileURLToPath(new URL("../scripts/build-native.mjs", import.meta.url));
    expect(() => execFileSync(process.execPath, [script, "--output", artifact], {
      env: { ...process.env, CC: join(root, "missing-compiler") }, stdio: "pipe",
    })).toThrow();
    expect(readFileSync(artifact, "utf8")).toBe("existing fixture artifact");
  });
});
