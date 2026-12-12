import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { prebuildPlatform } from "../src/native-paths.js";

// The compiled resolver is copied into a throwaway package layout, so its own location decides
// where dist/ and prebuilds/ are, as in an installed package.
let pkg: string;
let loads = 0;
beforeEach(() => {
  pkg = mkdtempSync(join(tmpdir(), "native-paths-"));
  mkdirSync(join(pkg, "dist"));
  copyFileSync(join(process.cwd(), "dist", "native-paths.js"), join(pkg, "dist", "native-paths.js"));
});
afterEach(() => { rmSync(pkg, { recursive: true, force: true }); });
async function resolver(): Promise<{ nativeHelperPath(name: string): string; sqliteBindingPath(version?: string): string | undefined }> {
  return import(`${pathToFileURL(join(pkg, "dist", "native-paths.js")).href}?load=${++loads}`);
}
const platform = prebuildPlatform();

describe("native helper resolution", () => {
  it("names this platform's prebuild directory", () => {
    expect(platform).toBe(`${process.platform}-${process.arch}`);
  });

  it.runIf(platform)("uses the prebuilt helper when no local build exists", async () => {
    for (const name of ["native-capture.node", "db-file-helper"]) {
      mkdirSync(join(pkg, "prebuilds", platform!), { recursive: true });
      writeFileSync(join(pkg, "prebuilds", platform!, name), "");
    }
    const { nativeHelperPath } = await resolver();
    expect(nativeHelperPath("native-capture.node")).toBe(join(pkg, "prebuilds", platform!, "native-capture.node"));
    expect(nativeHelperPath("db-file-helper")).toBe(join(pkg, "prebuilds", platform!, "db-file-helper"));
  });

  it.runIf(platform)("prefers a helper built on this machine over the prebuilt one", async () => {
    mkdirSync(join(pkg, "prebuilds", platform!), { recursive: true });
    writeFileSync(join(pkg, "prebuilds", platform!, "db-file-helper"), "");
    writeFileSync(join(pkg, "dist", "db-file-helper"), "");
    const { nativeHelperPath } = await resolver();
    expect(nativeHelperPath("db-file-helper")).toBe(join(pkg, "dist", "db-file-helper"));
  });

  it("returns the dist path when neither exists, and ignores another platform's prebuild", async () => {
    mkdirSync(join(pkg, "prebuilds", "other-platform"), { recursive: true });
    writeFileSync(join(pkg, "prebuilds", "other-platform", "native-capture.node"), "");
    const { nativeHelperPath } = await resolver();
    expect(nativeHelperPath("native-capture.node")).toBe(join(pkg, "dist", "native-capture.node"));
  });

  it("uses the shipped SQLite module only on a glibc older than better-sqlite3's own supports", async () => {
    const directory = join(pkg, "prebuilds", `linux-${process.arch}`), shipped = join(directory, "better_sqlite3.node"), { sqliteBindingPath } = await resolver();
    expect(sqliteBindingPath("2.31")).toBeUndefined(); // Not shipped for this architecture.
    mkdirSync(directory, { recursive: true }); writeFileSync(shipped, "");
    for (const version of ["2.28", "2.31", "2.33", "2.33.9000"]) expect(sqliteBindingPath(version), version).toBe(shipped);
    for (const version of ["2.34", "2.36", "2.40", "3.0", "", "unknown"]) expect(sqliteBindingPath(version), version).toBeUndefined();
    if (process.platform !== "linux") expect(sqliteBindingPath()).toBeUndefined();
  });
});
