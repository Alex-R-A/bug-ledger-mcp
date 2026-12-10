import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return {
    ...actual,
    resolve: (...paths: string[]): string => {
      const resolved = actual.resolve(...paths);
      if (paths.length === 1 && paths[0].endsWith("/")) return paths[0];
      return resolved;
    },
  };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");

  const wrappedRealpathSync = Object.assign(
    (...args: Parameters<typeof actual.realpathSync>) => Reflect.apply(actual.realpathSync, undefined, args),
    {
      native: (path: string, options?: Parameters<typeof actual.realpathSync>[1]) => {
        if (path !== "/" && path.endsWith("/")) {
          throw new Error(`mock-native-realpath-rejects-trailing-slash:${path}`);
        }
        return actual.realpathSync.native(path, options);
      },
    },
  );

  return {
    ...actual,
    realpathSync: wrappedRealpathSync,
  };
});

import type { Db } from "../src/db.js";

type OpsModule = typeof import("../src/ops.js");

type DbModule = typeof import("../src/db.js");

let openDb: DbModule["openDb"];
let ops: OpsModule;

let db: Db;
let work: string;
let project: string;

beforeAll(async () => {
  const dbModule = await import("../src/db.js");
  const opsModule = await import("../src/ops.js");
  openDb = dbModule.openDb;
  ops = opsModule;
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ledger-project-path-"));
  project = join(work, "demo-project") + "/";
  mkdirSync(project, { recursive: true });
  db = openDb(join(work, "ledger.db"));
});

afterEach(() => {
  db.close();
  rmSync(work, { recursive: true, force: true });
});

describe("project path normalization", () => {
  it("strips a non-root trailing separator before canonical realpath lookup", () => {
    const created = ops.createLedger(db, {
      project_key: "test_project",
      repo_path: project,
      name: "trailing-slash-project",
      model: "unit-test",
    });

    expect(created.repo_path).not.toBe(project);
    expect(created.repo_path.endsWith("/")).toBe(false);
    expect(created.repo_path.endsWith("demo-project")).toBe(true);
  });
});
