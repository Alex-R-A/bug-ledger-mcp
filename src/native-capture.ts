import { createRequire } from "node:module";
import { LedgerError } from "./util.js";
import { nativeHelperPath } from "./native-paths.js";

interface NativeCapture {
  openSource(root: string, path: string, rootDev: bigint, rootIno: bigint): number;
  openPrivateLog?: (directory: number, filename: string) => number;
  tryFileLock?: (descriptor: number, exclusive: boolean) => boolean;
}

let nativeCapture: NativeCapture | undefined;
function loadNativeCapture(): NativeCapture {
  if (nativeCapture) return nativeCapture;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new LedgerError("Reading source files is not supported on this system. Submit the location with start_line and metadata_only=true to record it without reading the file.", {
      code: "LOCATION_CAPTURE_UNSUPPORTED", field: "location.path", retry: "manual_decision",
    });
  }
  const filename = nativeHelperPath("native-capture.node");
  try {
    const loaded: unknown = createRequire(import.meta.url)(filename);
    if (typeof loaded !== "object" || loaded === null || !("openSource" in loaded)
      || typeof loaded.openSource !== "function") throw new Error("Invalid native capture module.");
    nativeCapture = loaded as NativeCapture;
    return nativeCapture;
  } catch (cause) {
    const error = new LedgerError(`Ledger's native helper for database locks and source capture is missing or incompatible. Check ${JSON.stringify(filename)}. Run bug-ledger-mcp build-native using the full path to the affected release's CLI, or npm run build in a source checkout.`, {
      code: "LOCATION_CAPTURE_UNAVAILABLE", field: "location.path", retry: "manual_decision",
    });
    error.cause = cause;
    throw error;
  }
}

export function openCapturedSource(root: string, path: string, rootDev: bigint, rootIno: bigint): number {
  try {
    return loadNativeCapture().openSource(root, path, rootDev, rootIno);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "NATIVE_CAPTURE_UNSUPPORTED") {
      throw new LedgerError("Reading source files is not supported on this system. Submit the location with start_line and metadata_only=true to record it without reading the file.", {
        code: "LOCATION_CAPTURE_UNSUPPORTED", field: "location.path", retry: "manual_decision",
      });
    }
    if (code === "NATIVE_CAPTURE_ARGUMENT") {
      throw new LedgerError("Source capture requires a canonical project-relative file path without NUL bytes or parent traversal.", {
        code: "LOCATION_PATH_INVALID", field: "location.path",
      });
    }
    if (code === "NATIVE_CAPTURE_IO") {
      const failure = new LedgerError(`Source capture failed: ${(error as Error).message}`, {
        code: "LOCATION_CAPTURE_IO", field: "location.path", retry: "manual_decision",
      });
      failure.cause = error;
      throw failure;
    }
    throw error;
  }
}

export function openPrivateLog(directory: number, filename: string): number {
  const open = loadNativeCapture().openPrivateLog;
  if (typeof open !== "function") {
    throw new LedgerError("The native helper cannot safely open diagnostic logs.", {
      code: "LOCATION_CAPTURE_UNAVAILABLE", retry: "manual_decision",
    });
  }
  return open(directory, filename);
}

export function loadNativeFileLock() {
  const lock = loadNativeCapture().tryFileLock;
  if (typeof lock !== "function") throw new Error("The native helper cannot guard database identities. Build a matching Ledger release.");
  return lock;
}

export function tryFileLock(descriptor: number, exclusive: boolean): boolean {
  const lock = loadNativeFileLock();
  return lock(descriptor, exclusive);
}
