import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, statSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { tryFileLock } from "./native-capture.js";

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  let failure: unknown;
  try { fsyncSync(fd); } catch (error) { failure = error; }
  try { closeSync(fd); }
  catch (error) { failure = failure === undefined ? error : new AggregateError([failure, error], "Guard directory synchronization and close failed."); }
  if (failure !== undefined) throw failure;
}

// The OS account's home, rather than HOME, keeps independently launched Ledger
// processes in one coordination domain even when their environments differ.
export function guardDirectory(): string {
  const home = userInfo().homedir, parent = join(home, ".ledger"), path = join(parent, "inode-guards");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error(`The Ledger database identity guard directory must be private and owned by this user. Check ownership and mode 0700 at ${JSON.stringify(path)}.`);
  return path;
}

function guardFile(path: string): number {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const opened = fstatSync(fd), named = lstatSync(path);
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.() || (opened.mode & 0o077) !== 0
      || opened.dev !== named.dev || opened.ino !== named.ino)
      throw new Error("A Ledger database identity guard file is not private or changed while opening.");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

const waitForGate = Atomics.wait.bind(Atomics);
function withGate<T>(gate: string, action: () => T): T {
  const fd = guardFile(gate), deadline = process.hrtime.bigint() + 5_000_000_000n;
  try {
    let locked = false;
    do {
      if (tryFileLock(fd, true)) { locked = true; break; }
      waitForGate(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    } while (process.hrtime.bigint() < deadline);
    if (!locked) throw new Error("The Ledger database identity guard is busy. Retry after other server startups finish.");
    return action();
  } finally { closeSync(fd); }
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function databaseIdentity(path: string): BigIntStats {
  const info = statSync(path, { bigint: true });
  if (!info.isFile()) throw new Error(`Database at ${JSON.stringify(path)} must be a regular file.`);
  if (info.nlink !== 1n) throw new Error(`Database at ${JSON.stringify(path)} has multiple hard links. Stop all writers and inspect the database and its sidecars before proceeding; different names can use different WALs.`);
  return info;
}

export interface DatabaseGuard { assertPath(): void; release(): void }

function markerText(descriptor: number): string {
  const size = fstatSync(descriptor).size;
  if (size > 65536) throw new Error("The Ledger database identity guard is invalid.");
  const bytes = Buffer.alloc(size);
  if (readSync(descriptor, bytes, 0, size, 0) !== size) throw new Error("Cannot read the Ledger database identity guard.");
  const value = bytes.toString("utf8");
  if (!Buffer.from(value, "utf8").equals(bytes)) throw new Error("The Ledger database identity guard is invalid.");
  return value;
}

function cleanlyClosed(path: string, identity: BigIntStats): boolean {
  try {
    if (!sameIdentity(identity, databaseIdentity(path))) return false;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try { lstatSync(path + suffix); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    }
    return true;
  } catch { return false; }
}

// Keep a shared OS lock for each connection's lifetime. The first holder writes
// the canonical filename; later holders of the same inode must use that name.
// A gate serializes opening and removal of per-inode lock files.
export function acquireDatabaseGuard(path: string, exclusive = false): DatabaseGuard {
  const identity = databaseIdentity(path), directory = guardDirectory();
  const lockPath = join(directory, `${identity.dev.toString(16)}-${identity.ino.toString(16)}`);
  // Unrelated database files do not all serialize through one global gate.
  const gate = join(directory, `gate-${((identity.dev ^ identity.ino) & 63n).toString(16)}`);
  let descriptor = -1;
  withGate(gate, () => {
    descriptor = guardFile(lockPath);
    try {
      if (tryFileLock(descriptor, true)) {
        const previous = markerText(descriptor);
        if (previous && previous !== path) {
          let absent = isAbsolute(previous) && !previous.includes("\0");
          for (const suffix of ["", "-wal", "-shm", "-journal"]) {
            try { lstatSync(previous + suffix); absent = false; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") absent = false; }
          }
          if (!absent) throw new Error(`This database was previously open under a different path and its shutdown could not be verified. Stop all writers and inspect ${JSON.stringify(previous)}, ${JSON.stringify(path)} and their SQLite sidecars. Keep the identity guard at ${JSON.stringify(lockPath)} until recovery is complete.`);
          ftruncateSync(descriptor, 0);
          writeFileSync(descriptor, path, "utf8");
        } else if (!previous) {
          writeFileSync(descriptor, path, "utf8");
        }
        // The first holder also makes a newly created guard directory durable.
        syncDirectory(dirname(dirname(directory)));
        syncDirectory(dirname(directory));
        fsyncSync(descriptor);
        syncDirectory(directory);
        if (!exclusive && !tryFileLock(descriptor, false)) throw new Error("Cannot retain the Ledger database identity guard.");
      } else if (exclusive || !tryFileLock(descriptor, false)) {
        throw new Error("The Ledger database identity guard is busy. Close clients and stop writers before switching databases.");
      }
      const previous = markerText(descriptor);
      if (previous !== path)
        throw new Error(`This database is already open under a different path. Stop all writers and inspect ${JSON.stringify(previous)}, ${JSON.stringify(path)} and their SQLite sidecars.`);
    } catch (error) { closeSync(descriptor); descriptor = -1; throw error; }
  });
  let released = false;
  const assertPath = () => {
    if (!sameIdentity(identity, databaseIdentity(path)))
      throw new Error("The Ledger database file changed during startup. Stop all writers and inspect the database and its sidecars.");
  };
  return {
    assertPath,
    release() {
      if (released) return;
      released = true;
      try {
        withGate(gate, () => {
          if (!tryFileLock(descriptor, true)) return;
          if (!cleanlyClosed(path, identity)) return;
          const opened = fstatSync(descriptor), named = lstatSync(lockPath);
          if (opened.dev !== named.dev || opened.ino !== named.ino)
            throw new Error("The Ledger database identity guard changed while closing.");
          unlinkSync(lockPath);
          syncDirectory(directory);
        });
      } finally { closeSync(descriptor); }
    },
  };
}
