import { afterEach, describe, expect, it } from "vitest";
import childProcess from "node:child_process";
import fs, { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("database file permission updates", () => {
  it.each(["symlink", "regular"] as const)("does not chmod a %s file substituted between inspection and open", (kind) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-secure-race-")));
    directories.push(directory);
    const database = join(directory, "ledger.db"), wal = database + "-wal", victim = join(directory, "victim");
    openDb(database).close();
    writeFileSync(victim, "unrelated", { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    const original = childProcess.spawnSync;
    let swapped = false;
    childProcess.spawnSync = ((...args: Parameters<typeof childProcess.spawnSync>) => {
      const helperArgs = args[1];
      if (!Array.isArray(helperArgs) || !helperArgs.includes("secure") || !helperArgs.includes(wal) || swapped) {
        return Reflect.apply(original, childProcess, args);
      }
      swapped = true;
      fs.renameSync(wal, wal + ".held");
      try {
        if (kind === "symlink") fs.symlinkSync(victim, wal);
        else fs.renameSync(victim, wal);
        try { return Reflect.apply(original, childProcess, args); }
        finally {
          if (kind === "symlink") fs.unlinkSync(wal);
          else fs.renameSync(wal, victim);
        }
      } finally { fs.renameSync(wal + ".held", wal); }
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    try {
      expect(() => openDb(database)).toThrow();
      expect(swapped).toBe(true);
      expect(statSync(victim).mode & 0o777).toBe(0o644);
      expect(fs.readFileSync(victim, "utf8")).toBe("unrelated");
    } finally {
      childProcess.spawnSync = original;
      syncBuiltinESMExports();
    }
  });

  it("fails closed when the database file helper cannot start", () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ledger-secure-helper-")));
    directories.push(directory);
    const database = join(directory, "ledger.db");
    openDb(database).close();
    const original = childProcess.spawnSync;
    childProcess.spawnSync = ((...args: Parameters<typeof childProcess.spawnSync>) => {
      if (String(args[0]).endsWith("/db-file-helper")) {
        return Reflect.apply(original, childProcess, [join(directory, "missing-helper"), ...args.slice(1)]);
      }
      return Reflect.apply(original, childProcess, args);
    }) as typeof childProcess.spawnSync;
    syncBuiltinESMExports();
    try {
      expect(() => openDb(database, { initialize: false }))
        .toThrow("The native database file helper is missing, incompatible, or did not finish.");
    } finally {
      childProcess.spawnSync = original;
      syncBuiltinESMExports();
    }
  });
});
