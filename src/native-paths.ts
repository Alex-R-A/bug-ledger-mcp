import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Platform directory name under prebuilds/, or undefined when no prebuilt helpers can apply. */
export function prebuildPlatform(): string | undefined {
  if (process.platform === "darwin") return `darwin-${process.arch}`;
  if (process.platform !== "linux") return undefined;
  // The Linux prebuilds link against glibc; a musl system (Alpine) must build its own.
  return glibcVersion() === undefined ? undefined : `linux-${process.arch}`;
}

let glibc: string | null | undefined;
function glibcVersion(): string | undefined {
  if (glibc !== undefined) return glibc ?? undefined;
  // Without excludeNetwork, the report can wait on name lookups.
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
  const excluded = report?.excludeNetwork;
  if (report) report.excludeNetwork = true;
  try { glibc = (report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime ?? null; }
  finally { if (report) report.excludeNetwork = excluded; }
  return glibc ?? undefined;
}

/**
 * better-sqlite3's own Linux binary needs glibc 2.34. On an older glibc, returns the same
 * version compiled against glibc 2.28, which prebuilds/ ships; otherwise undefined, which
 * leaves the choice to better-sqlite3.
 */
export function sqliteBindingPath(version = process.platform === "linux" ? glibcVersion() : undefined): string | undefined {
  const match = /^(\d+)\.(\d+)/.exec(version ?? "");
  if (!match || Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 34)) return undefined;
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", "prebuilds", `linux-${process.arch}`, "better_sqlite3.node");
  return existsSync(path) ? path : undefined;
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
