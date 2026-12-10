import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Platform directory name under prebuilds/, or undefined when no prebuilt helpers can apply. */
export function prebuildPlatform(): string | undefined {
  if (process.platform === "darwin") return `darwin-${process.arch}`;
  if (process.platform !== "linux") return undefined;
  // The Linux prebuilds link against glibc; a musl system (Alpine) must build its own.
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime ? `linux-${process.arch}` : undefined;
}

const resolved = new Map<string, string>();
/**
 * Path of a native helper. A copy built on this machine (dist/, by `npm run build` or
 * `bug-ledger-mcp build-native`) takes precedence over the prebuilt one shipped in prebuilds/.
 * When neither exists the dist/ path is returned, and opening it reports the helper as missing.
 */
export function nativeHelperPath(name: "native-capture.node" | "db-file-helper"): string {
  const cached = resolved.get(name);
  if (cached !== undefined) return cached;
  const path = locate(name);
  resolved.set(name, path);
  return path;
}

function locate(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..");
  const built = join(root, "dist", name);
  if (existsSync(built)) return built;
  const platform = prebuildPlatform();
  const prebuilt = platform === undefined ? undefined : join(root, "prebuilds", platform, name);
  return prebuilt !== undefined && existsSync(prebuilt) ? prebuilt : built;
}
