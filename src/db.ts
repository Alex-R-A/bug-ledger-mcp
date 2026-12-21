import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { homedir, userInfo } from "node:os";
import { randomBytes } from "node:crypto";
import { assertWellFormedText, normalizeEnum, normalizeTag, openLedgerDatabasePaths, parseBugId, sqliteLockKind } from "./util.js";
import { registerTimestampSortKey, storedTimestampMillis } from "./timestamps.js";
import { acquireDatabaseGuard, guardDirectory, type DatabaseGuard } from "./db-guard.js";
import { loadNativeFileLock } from "./native-capture.js";
import { nativeHelperPath, sqliteBindingPath } from "./native-paths.js";

export type Db = Database.Database;

/** Opens SQLite with the module that fits this system; see sqliteBindingPath. */
export function connectSqlite(path: string, options: Database.Options = {}): Db {
  // Without Node-API 10 the module crashes the process instead of failing to load.
  if (Number(process.versions.napi) < 10) throw new Error(`Ledger needs Node.js 22.14 or newer (23.6 or newer on Node 23). This is ${process.version}, at ${process.execPath}.`);
  return new Database(path, { ...options, nativeBinding: sqliteBindingPath() });
}
export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export function unshadowedRowid(db: Db, table: "bugs" | "edit_log" | "bug_notes" | "ledger_notes" | "project_notes"): "rowid" | "_rowid_" | "oid" | undefined {
  const layout = db.prepare(`PRAGMA main.table_list(${table})`).get() as { type: string; wr: number } | undefined;
  if (layout?.type !== "table" || layout.wr !== 0) return undefined;
  const columns = new Set((db.prepare(`PRAGMA table_xinfo(${table})`).all() as { name: string }[])
    .map(column => column.name.toLowerCase()));
  return (["rowid", "_rowid_", "oid"] as const).find(name => !columns.has(name));
}

function pathEntry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function resolveExistingPrefix(path: string): string {
  let existing = path;
  const missing: string[] = [];
  // Stop at dangling symlinks so native realpath reports the broken target.
  while (!pathEntry(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error(`Ledger database path cannot be resolved: "${path}".`);
    missing.unshift(basename(existing));
    existing = parent;
  }
  if (missing.includes("..")) throw new Error(`Ledger database path traverses an unresolved directory: "${path}".`);
  return join(realpathSync.native(existing), ...missing);
}

export function canonicalDbPath(path: string): string {
  if (path.trim().length === 0) throw new Error("Ledger database path must not be blank.");
  if (path !== path.trim()) throw new Error("Ledger database path must not start or end with whitespace.");
  if (!isAbsolute(path)) throw new Error(`Ledger database path must be absolute; received "${path}".`);
  if (/\/(?:\.{1,2})?$/.test(path)) throw new Error("The database path must end with a filename, not a directory.");

  const canonical = resolveExistingPrefix(path);
  if (/\/\.ledger-upgrade-[a-z0-9]{6}\/ledger\.partial$/i.test(canonical)) {
    throw new Error("This is a private upgrade file. Keep it with its sidecars. Only use the verified destination after a successful upgrade.");
  }
  // A zero-byte file can also be initialized. Preserve access to databases
  // created by older versions, including files inside the backup directory.
  if (!pathEntry(canonical)?.size) {
    if (/(?:^|\/)node_modules(?:\/|$)/i.test(canonical)) {
      throw new Error("Choose a database outside node_modules. Installing, updating or removing packages can delete that directory.");
    }
    for (const home of new Set([homedir(), userInfo().homedir])) {
      const root = resolveExistingPrefix(join(home, ".ledger"));
      // Missing components have no on-disk spelling on case-insensitive volumes.
      const name = relative(root.toLowerCase(), canonical.toLowerCase());
      if (!name || /^(?:backups$|(?:logs|inode-guards)(?:\/|$))/.test(name)) {
        throw new Error("That path is reserved by Ledger. Choose a file outside logs and inode-guards, leaving .ledger and backups as directories.");
      }
    }
  }
  const output = join(import.meta.dirname, "..", "dist");
  if (canonical === output || canonical.startsWith(output + "/")) {
    throw new Error("Keep the Ledger database outside this package's dist directory. Builds replace the entire directory.");
  }
  // The SQLite driver trims filenames, so filesystem checks must use the same
  // path even when a symlink resolves to a whitespace-suffixed filename.
  if (canonical !== canonical.trim()) throw new Error("Ledger database path must not start or end with whitespace.");
  if ([path, canonical].some(candidate => SQLITE_SIDECAR_SUFFIXES.some(suffix => basename(candidate).toLowerCase().endsWith(suffix)))) {
    throw new Error("A Ledger database must not use a SQLite sidecar filename.");
  }
  return canonical;
}

export function requireExistingDb(): boolean {
  const value = process.env.LEDGER_REQUIRE_EXISTING_DB;
  if (value === undefined || value === "0") return false;
  if (value === "1") return true;
  throw new Error("Set LEDGER_REQUIRE_EXISTING_DB to 1 to require an existing database, or 0 to allow creation. No database was opened.");
}

export function defaultDbPath(): string {
  if (process.env.LEDGER_DB !== undefined) return canonicalDbPath(process.env.LEDGER_DB);
  const directory = join(homedir(), ".ledger");
  const current = `ledger-v${SCHEMA_VERSION}.db`;
  const path = canonicalDbPath(join(directory, current));
  if (!pathEntry(path)?.size && existsSync(directory) && readdirSync(directory).some(name => {
    // During first startup the current file can still be empty. Let openDb
    // distinguish its live journal from an orphan before opening SQLite.
    if (name === current || (name === current + "-journal" && existsSync(path))) return false;
    return /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/i.test(name);
  })) {
    throw new Error("Found other database files in ~/.ledger. Set LEDGER_DB explicitly or use setup <client> --database with the verified file. No database was created.");
  }
  return path;
}

export function assertSafeDefaultSelection(
  legacyPath?: string,
  explicitDb = process.env.LEDGER_DB !== undefined,
): { initialize: boolean } {
  let legacyPaths: string[];
  if (legacyPath !== undefined) legacyPaths = [legacyPath];
  else {
    const directory = join(homedir(), ".ledger");
    let names: string[];
    try { names = readdirSync(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    const current = `ledger-v${SCHEMA_VERSION}.db`;
    // A differently cased directory entry can be the implicit path itself.
    const currentAlias = !names.includes(current) && pathEntry(join(directory, current));
    legacyPaths = names.filter(name => /^ledger-v[0-9]+\.db$/i.test(name)
      && name !== current && !(currentAlias && name.toLowerCase() === current))
      .sort().map(name => join(directory, name));
  }
  const existingLegacy = legacyPaths.find(pathEntry);
  const legacyExists = existingLegacy !== undefined;
  if (!explicitDb && legacyExists) {
    throw new Error(
      `Another versioned Ledger default database path exists at "${existingLegacy}". Set LEDGER_DB explicitly to an existing verified schema-${SCHEMA_VERSION} database before starting Ledger. If an upgrade is needed, upgrade a copy using a supported migration first. No database was opened.`,
    );
  }
  return { initialize: !legacyExists };
}

// INVARIANT FOR LLMS AND HUMANS: every incompatible change to SCHEMA below MUST
// increment SCHEMA_VERSION. The implicit database filename includes this value;
// existing databases are upgraded only by the explicit copy-upgrade command.
// Startup never upgrades or replaces an existing data file.
export const SCHEMA_VERSION = 20;
// "LDGR" in ASCII, stored in SQLite's 32-bit application ID field.
export const APPLICATION_ID = 0x4c444752;

const SCHEMA = `
  CREATE TABLE ledgers (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    name TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    tree_commit TEXT,
    tree_dirty INTEGER,
    creator_model TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (project_key, repo_path, name)
  );

  CREATE TABLE bugs (
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    code_path TEXT NOT NULL,
    invariant TEXT NOT NULL,
    failure TEXT NOT NULL,
    evidence TEXT NOT NULL,
    reproduction TEXT NOT NULL,
    smallest_safe_fix TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low','informational')),
    original_severity TEXT,
    confidence TEXT NOT NULL CHECK (confidence IN ('super_high','high','medium','low','very_low')),
    categories TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    false_positive_risk TEXT,
    possible_duplicate_note TEXT,
    reporter_actor TEXT NOT NULL,
    reporter_model TEXT,
    created_at TEXT NOT NULL,
    verdict TEXT NOT NULL DEFAULT 'pending' CHECK (verdict IN ('pending','confirmed','partial','refuted')),
    verdict_rationale TEXT,
    counter_evidence TEXT,
    verifier_actor TEXT,
    verified_at TEXT,
    resolution TEXT NOT NULL DEFAULT 'open' CHECK (resolution IN ('open','fixed','already_fixed','wont_fix')),
    commit_hash TEXT,
    resolution_reason TEXT,
    resolver_actor TEXT,
    resolved_at TEXT,
    duplicate_of INTEGER,
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (ledger_id, seq)
  );
  -- No index on bugs(ledger_id): the (ledger_id, seq) primary key already serves
  -- every ledger-scoped query as a covering range scan, so a separate single-
  -- column index only added write cost.

  CREATE TABLE bug_locations (
    ledger_id TEXT NOT NULL,
    bug_seq INTEGER NOT NULL,
    idx INTEGER NOT NULL,
    path TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    excerpt TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    -- Hash of the FULL captured range (start_line..end_line), independent of the
    -- display excerpt which is truncated to 50 lines. Drift compares this so a
    -- change anywhere in a long location, including its truncated tail, is caught.
    content_hash TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (ledger_id, bug_seq, idx),
    FOREIGN KEY (ledger_id, bug_seq) REFERENCES bugs(ledger_id, seq)
  );
  CREATE INDEX idx_locations_path ON bug_locations(ledger_id, path);

  CREATE TABLE bug_notes (
    ledger_id TEXT NOT NULL,
    bug_seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    text TEXT NOT NULL,
    FOREIGN KEY (ledger_id, bug_seq) REFERENCES bugs(ledger_id, seq)
  );
  CREATE INDEX idx_notes_bug ON bug_notes(ledger_id, bug_seq);

  CREATE TABLE edit_log (
    ledger_id TEXT NOT NULL,
    bug_seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    forced INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    FOREIGN KEY (ledger_id, bug_seq) REFERENCES bugs(ledger_id, seq)
  );
  CREATE INDEX idx_edit_log_bug ON edit_log(ledger_id, bug_seq);

  -- Per-ledger file inventory: a durable, deduped hard copy of the files an audit
  -- means to cover, with an optional check-off (done) and the agent each file was
  -- dispatched to. The PK doubles as the dedup constraint and the path-ordered
  -- range index every list/dir query uses. done_at IS NULL means still to scan.
  CREATE TABLE scan_targets (
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    path TEXT NOT NULL,
    added_at TEXT NOT NULL,
    added_by TEXT NOT NULL,
    done_at TEXT,
    done_by TEXT,
    assigned_to TEXT,
    PRIMARY KEY (ledger_id, path)
  );

  CREATE TABLE lists (
    id TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    name TEXT NOT NULL,
    data_json TEXT,
    assigned_to TEXT,
    created_by TEXT NOT NULL,
    parent_item_id TEXT,
    created_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX idx_lists_root_name ON lists(ledger_id, name) WHERE parent_item_id IS NULL;
  CREATE INDEX idx_lists_discovery ON lists(ledger_id, created_at, id);

  CREATE TABLE list_items (
    id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL REFERENCES lists(id),
    kind TEXT NOT NULL CHECK (kind IN ('task','list')),
    content TEXT NOT NULL,
    data_json TEXT,
    position INTEGER NOT NULL,
    status TEXT,
    resolution_json TEXT,
    assigned_to TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    completed_by TEXT,
    completed_at TEXT,
    child_list_id TEXT UNIQUE REFERENCES lists(id),
    CHECK (
      (kind = 'task' AND child_list_id IS NULL AND status IN ('pending','done')) OR
      (kind = 'list' AND child_list_id IS NOT NULL AND status IS NULL AND resolution_json IS NULL
        AND assigned_to IS NULL AND completed_by IS NULL AND completed_at IS NULL)
    )
  );
  CREATE INDEX idx_list_items_order ON list_items(list_id, position, id);
  CREATE TABLE work_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ledger_id TEXT NOT NULL,
    list_id TEXT,
    related_list_id TEXT,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('list','item')),
    subject_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    old_value_json TEXT,
    new_value_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_work_events_list ON work_events(ledger_id, list_id, id);
  CREATE INDEX idx_work_events_related_list ON work_events(ledger_id, related_list_id, id);
  CREATE INDEX idx_work_events_subject ON work_events(ledger_id, subject_kind, subject_id, id);

  CREATE TRIGGER bugs_safe_seq_insert
  BEFORE INSERT ON bugs
  WHEN NEW.seq < 1 OR NEW.seq > 9007199254740991
  BEGIN
    SELECT RAISE(ABORT, 'bug seq is outside the JavaScript safe-integer range');
  END;

  CREATE TRIGGER bugs_safe_seq_update
  BEFORE UPDATE OF seq ON bugs
  WHEN NEW.seq < 1 OR NEW.seq > 9007199254740991
  BEGIN
    SELECT RAISE(ABORT, 'bug seq is outside the JavaScript safe-integer range');
  END;
`;

export const ADDITIONS_13_TO_14 = `
  ALTER TABLE bugs ADD COLUMN assigned_to TEXT;
  ALTER TABLE bugs ADD COLUMN work_state TEXT;
  ALTER TABLE bugs ADD COLUMN blocking_reason TEXT;

  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('ledger','bug','item')),
    subject_id TEXT NOT NULL,
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    char_length INTEGER NOT NULL CHECK (char_length >= 0),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE INDEX idx_attachments_subject ON attachments(ledger_id, subject_kind, subject_id, id);

  CREATE TABLE bug_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    bug_seq INTEGER NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN ('filed','resolved','reopened')),
    at TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    old_resolution TEXT,
    new_resolution TEXT
  );
  CREATE INDEX idx_bug_events_ledger ON bug_events(ledger_id, id);

  CREATE TRIGGER bugs_filed_event
  AFTER INSERT ON bugs
  BEGIN
    INSERT INTO bug_events (ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution)
    VALUES (NEW.ledger_id, NEW.seq, 'filed', NEW.created_at, NEW.reporter_actor, NULL, NEW.resolution);
  END;

  CREATE TRIGGER bugs_resolution_event
  AFTER INSERT ON edit_log
  WHEN NEW.field = 'resolution'
    AND NEW.old_value IN ('open','fixed','already_fixed','wont_fix')
    AND NEW.new_value IN ('open','fixed','already_fixed','wont_fix')
    AND NEW.old_value != NEW.new_value
  BEGIN
    INSERT INTO bug_events (ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution)
    VALUES (NEW.ledger_id, NEW.bug_seq, CASE WHEN NEW.new_value = 'open' THEN 'reopened' ELSE 'resolved' END,
      NEW.at, NEW.actor, NEW.old_value, NEW.new_value);
  END;
`;

export const ADDITIONS_14_TO_15 = `
  CREATE INDEX idx_work_events_subject_global ON work_events(subject_kind,subject_id,id);
  ALTER TABLE ledgers ADD COLUMN bug_prefix TEXT;
  CREATE UNIQUE INDEX idx_ledgers_bug_prefix ON ledgers(bug_prefix) WHERE bug_prefix IS NOT NULL;
  ALTER TABLE bugs ADD COLUMN uid TEXT;
  ALTER TABLE bugs ADD COLUMN public_id TEXT;
  UPDATE bugs SET uid = 'bug:' || ledger_id || ':' || seq;
  CREATE UNIQUE INDEX idx_bugs_uid ON bugs(uid);
  CREATE UNIQUE INDEX idx_bugs_public_id ON bugs(public_id) WHERE public_id IS NOT NULL;
  CREATE TRIGGER bugs_initialize_uid
  AFTER INSERT ON bugs
  WHEN NEW.uid IS NULL
  BEGIN
    UPDATE bugs SET uid = 'bug:' || NEW.ledger_id || ':' || NEW.seq
    WHERE ledger_id = NEW.ledger_id AND seq = NEW.seq;
  END;
  ALTER TABLE bug_events ADD COLUMN bug_uid TEXT REFERENCES bugs(uid) DEFERRABLE INITIALLY DEFERRED;
  UPDATE bug_events SET bug_uid = (
    SELECT uid FROM bugs WHERE bugs.ledger_id = bug_events.ledger_id AND bugs.seq = bug_events.bug_seq
  );
  CREATE INDEX idx_bug_events_uid ON bug_events(bug_uid, id);
  DROP TRIGGER bugs_filed_event;
  CREATE TRIGGER bugs_filed_event
  AFTER INSERT ON bugs
  BEGIN
    INSERT INTO bug_events (ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution, bug_uid)
    VALUES (NEW.ledger_id, NEW.seq, 'filed', NEW.created_at, NEW.reporter_actor, NULL, NEW.resolution,
      COALESCE(NEW.uid, 'bug:' || NEW.ledger_id || ':' || NEW.seq));
  END;
  DROP TRIGGER bugs_resolution_event;
  CREATE TRIGGER bugs_resolution_event
  AFTER INSERT ON edit_log
  WHEN NEW.field = 'resolution'
    AND NEW.old_value IN ('open','fixed','already_fixed','wont_fix')
    AND NEW.new_value IN ('open','fixed','already_fixed','wont_fix')
    AND NEW.old_value != NEW.new_value
  BEGIN
    INSERT INTO bug_events (ledger_id, bug_seq, event_type, at, actor_id, old_resolution, new_resolution, bug_uid)
    VALUES (NEW.ledger_id, NEW.bug_seq, CASE WHEN NEW.new_value = 'open' THEN 'reopened' ELSE 'resolved' END,
      NEW.at, NEW.actor, NEW.old_value, NEW.new_value,
      (SELECT uid FROM bugs WHERE ledger_id = NEW.ledger_id AND seq = NEW.bug_seq));
  END;
  ALTER TABLE bug_locations ADD COLUMN file_hash TEXT;
  ALTER TABLE list_items ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';

  CREATE TABLE ledger_notes (
    id TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    actor_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_ledger_notes_order ON ledger_notes(ledger_id, created_at, id);

  CREATE TABLE bug_move_aliases (
    source_ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    alias_id TEXT NOT NULL,
    source_seq INTEGER NOT NULL CHECK (typeof(source_seq) = 'integer' AND source_seq BETWEEN 1 AND 9007199254740991),
    bug_uid TEXT NOT NULL REFERENCES bugs(uid),
    created_at TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    PRIMARY KEY (source_ledger_id, alias_id),
    UNIQUE (source_ledger_id, source_seq)
  );
  CREATE INDEX idx_bug_move_aliases_uid ON bug_move_aliases(bug_uid);

  CREATE TABLE record_links (
    id TEXT PRIMARY KEY,
    left_kind TEXT NOT NULL CHECK (left_kind IN ('bug','item')),
    left_id TEXT NOT NULL,
    left_ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    right_kind TEXT NOT NULL CHECK (right_kind IN ('bug','item')),
    right_id TEXT NOT NULL,
    right_ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (left_kind, left_id, right_kind, right_id),
    CHECK (left_kind < right_kind OR (left_kind = right_kind AND left_id < right_id))
  );
  CREATE INDEX idx_record_links_right ON record_links(right_kind, right_id);
`;

export const ADDITIONS_16_TO_17 = `
  CREATE TABLE queues (
    id TEXT PRIMARY KEY,
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    name TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fifo','lifo')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
      CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
    UNIQUE (ledger_id, name)
  );

  CREATE TABLE queue_items (
    id TEXT PRIMARY KEY,
    queue_id TEXT NOT NULL REFERENCES queues(id),
    seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq BETWEEN 1 AND 9007199254740991),
    content TEXT NOT NULL,
    data_json TEXT,
    reference_kind TEXT CHECK (reference_kind IN ('bug','item')),
    reference_id TEXT,
    reference_ledger_id TEXT,
    enqueued_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    enqueue_request_id TEXT NOT NULL,
    enqueue_payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','reserved','done')),
    active_claim_id TEXT REFERENCES queue_claims(id) DEFERRABLE INITIALLY DEFERRED,
    completed_by TEXT,
    completed_at TEXT,
    UNIQUE (queue_id, seq),
    UNIQUE (queue_id, enqueue_request_id),
    CHECK (
      (reference_kind IS NULL AND reference_id IS NULL AND reference_ledger_id IS NULL) OR
      (reference_kind IS NOT NULL AND reference_id IS NOT NULL AND reference_ledger_id IS NOT NULL)
    ),
    CHECK (
      (state = 'waiting' AND active_claim_id IS NULL AND completed_by IS NULL AND completed_at IS NULL) OR
      (state = 'reserved' AND active_claim_id IS NOT NULL AND completed_by IS NULL AND completed_at IS NULL) OR
      (state = 'done' AND active_claim_id IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL)
    )
  );
  CREATE INDEX idx_queue_items_ready ON queue_items(queue_id, state, seq);

  CREATE TABLE queue_claims (
    id TEXT PRIMARY KEY,
    queue_id TEXT NOT NULL REFERENCES queues(id),
    request_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    item_id TEXT REFERENCES queue_items(id),
    state TEXT NOT NULL CHECK (state IN ('reserved','released','done','empty')),
    reserved_at TEXT NOT NULL,
    finished_at TEXT,
    finished_by TEXT,
    UNIQUE (queue_id, request_id),
    CHECK (
      (state = 'empty' AND item_id IS NULL AND finished_at IS NULL AND finished_by IS NULL) OR
      (state = 'reserved' AND item_id IS NOT NULL AND finished_at IS NULL AND finished_by IS NULL) OR
      (state IN ('released','done') AND item_id IS NOT NULL AND finished_at IS NOT NULL AND finished_by IS NOT NULL)
    )
  );
`;

export const ADDITIONS_17_TO_18 = `
  CREATE TABLE bug_references (
    id TEXT PRIMARY KEY,
    source_bug_uid TEXT NOT NULL REFERENCES bugs(uid),
    target_bug_uid TEXT NOT NULL REFERENCES bugs(uid),
    actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (source_bug_uid, target_bug_uid),
    CHECK (source_bug_uid != target_bug_uid)
  );
  CREATE INDEX idx_bug_references_target ON bug_references(target_bug_uid, id);
`;

const QUEUE_ITEMS_18 = ADDITIONS_16_TO_17.match(/CREATE TABLE queue_items \([\s\S]*?\n  \);/)![0];
const QUEUE_ITEMS_19 = QUEUE_ITEMS_18
  .replace("state IN ('waiting','reserved','done')", "state IN ('waiting','reserved','done','parked')")
  .replace("    completed_at TEXT,", `    completed_at TEXT,
    -- Last parking metadata is retained after resuming the same queue item.
    parked_reason TEXT,
    parked_by TEXT,
    parked_at TEXT,`)
  .replace("(state = 'done' AND active_claim_id IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL)",
    `(state = 'done' AND active_claim_id IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL) OR
      (state = 'parked' AND active_claim_id IS NULL AND completed_by IS NULL AND completed_at IS NULL
        AND typeof(parked_reason) = 'text' AND length(CAST(trim(parked_reason, char(9,10,11,12,13,32)) AS BLOB)) > 0
        AND typeof(parked_by) = 'text' AND length(CAST(trim(parked_by, char(9,10,11,12,13,32)) AS BLOB)) > 0
        AND typeof(parked_at) = 'text' AND length(CAST(trim(parked_at, char(9,10,11,12,13,32)) AS BLOB)) > 0)`);

export const ADDITIONS_18_TO_19 = `
  ALTER TABLE attachments ADD COLUMN metadata_json TEXT;
  CREATE INDEX idx_attachments_hash ON attachments(ledger_id, content_hash, id);

  -- Nonqueue request receipts remain durable; there is no implicit expiry.
  CREATE TABLE operation_receipts (
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
    request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
    actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
    payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (ledger_id, operation, request_id)
  );

  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    creator_model TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
      CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991)
  );

  CREATE TABLE project_ledgers (
    project_id TEXT NOT NULL REFERENCES projects(id),
    ledger_id TEXT NOT NULL REFERENCES ledgers(id),
    linked_by TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    PRIMARY KEY (project_id, ledger_id)
  );
  CREATE INDEX idx_project_ledgers_ledger ON project_ledgers(ledger_id, project_id);

  CREATE TABLE project_links (
    parent_id TEXT NOT NULL REFERENCES projects(id),
    child_id TEXT NOT NULL REFERENCES projects(id),
    linked_by TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    PRIMARY KEY (parent_id, child_id),
    CHECK (parent_id != child_id)
  );
  CREATE INDEX idx_project_links_child ON project_links(child_id, parent_id);

  CREATE TABLE project_notes (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    actor_id TEXT NOT NULL,
    model TEXT,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_project_notes_order ON project_notes(project_id, created_at, id);

  CREATE TABLE mcp_feedback (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('bug','feature')),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    tool_name TEXT,
    observed TEXT,
    expected TEXT,
    steps_json TEXT,
    context_json TEXT,
    status TEXT NOT NULL CHECK (status IN ('new','needs_info','accepted','deferred','resolved','declined')),
    revision INTEGER NOT NULL
      CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
    server_version TEXT NOT NULL,
    server_schema INTEGER NOT NULL
      CHECK (typeof(server_schema) = 'integer' AND server_schema BETWEEN 1 AND 9007199254740991),
    server_commit TEXT,
    server_built_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
    UNIQUE (actor_id, request_id)
  );

  CREATE TABLE mcp_feedback_history (
    id TEXT PRIMARY KEY,
    feedback_id TEXT NOT NULL REFERENCES mcp_feedback(id),
    at TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    model TEXT NOT NULL,
    old_status TEXT NOT NULL CHECK (old_status IN ('new','needs_info','accepted','deferred','resolved','declined')),
    new_status TEXT NOT NULL CHECK (new_status IN ('new','needs_info','accepted','deferred','resolved','declined')),
    reason TEXT NOT NULL,
    revision_after INTEGER NOT NULL
      CHECK (typeof(revision_after) = 'integer' AND revision_after BETWEEN 1 AND 9007199254740991),
    UNIQUE (feedback_id, revision_after)
  );
`;

export const ADDITIONS_19_TO_20 = `
  ALTER TABLE bug_notes ADD COLUMN note_id TEXT NOT NULL DEFAULT '';
  UPDATE bug_notes SET note_id='N-' || lower(hex(randomblob(16)));
  CREATE UNIQUE INDEX idx_bug_notes_id ON bug_notes(note_id);
  CREATE TRIGGER bug_notes_initialize_id
  AFTER INSERT ON bug_notes WHEN NEW.note_id=''
  BEGIN
    UPDATE bug_notes SET note_id='N-' || lower(hex(randomblob(16))) WHERE rowid=NEW.rowid;
  END;

  ALTER TABLE bug_locations ADD COLUMN metadata_only INTEGER NOT NULL DEFAULT 0 CHECK (metadata_only IN (0,1));
`;

export function backfillLegacyProjects(db: Db): void {
  const encoding = db.pragma("encoding", { simple: true }) as string;
  if (!["UTF-8", "UTF-16le", "UTF-16be"].includes(encoding)) {
    throw new Error(`Cannot backfill projects: unsupported database encoding ${encoding}.`);
  }
  const at = new Date().toISOString();
  const project = db.prepare(`INSERT INTO projects
    (id,project_key,name,description,created_by,creator_model,created_at,updated_at,revision)
    VALUES(?,?,?,'','schema-upgrade',NULL,?,?,1)`);
  const link = db.prepare(`INSERT INTO project_ledgers(project_id,ledger_id,linked_by,linked_at)
    SELECT ?,id,'schema-upgrade',? FROM ledgers WHERE project_key COLLATE BINARY = ?`);
  // Legacy keys can carry custom collations. Group by their actual stored
  // identities, rather than recanonicalizing or merging case variants.
  const keys = db.prepare(`SELECT DISTINCT project_key COLLATE BINARY AS project_key,
    typeof(project_key) AS storage_type, CAST(project_key AS BLOB) AS raw_key FROM ledgers`)
    .all() as { project_key: unknown; storage_type: string; raw_key: Buffer }[];
  for (const row of keys) {
    if (row.storage_type !== "text" || typeof row.project_key !== "string" || normalizeEnum(row.project_key).length === 0) {
      throw new Error("Cannot backfill projects: a legacy ledgers.project_key is not valid non-empty text.");
    }
    assertWellFormedText(row.project_key, "project_key");
    const bytes = Buffer.from(row.project_key, encoding === "UTF-8" ? "utf8" : "utf16le");
    if (encoding === "UTF-16be") bytes.swap16();
    if (!bytes.equals(row.raw_key)) {
      throw new Error("Cannot backfill projects: a legacy ledgers.project_key contains invalid encoded text.");
    }
    const id = `P-${randomBytes(8).toString("hex")}`;
    project.run(id, row.project_key, row.project_key, at, at);
    link.run(id, at, row.project_key);
  }
}

function normalizedTriggerSql(sql: string): string {
  const tokens: string[] = [];
  const pattern = /(?:\s+|--[^\r\n]*(?:\r\n?|\n|$)|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\])|([A-Za-z_$][A-Za-z0-9_$]*|[0-9]+|\|\||!=|<>|<=|>=|==|->|[\s\S])/gy;
  let offset = 0;
  while (offset < sql.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(sql);
    if (!match || match.index !== offset) throw new Error("Invalid SQL tokenization.");
    offset = pattern.lastIndex;
    if (match[1] !== undefined) tokens.push(`string:${match[1]}`);
    else if (match[2] !== undefined) {
      const quoted = match[2], closing = quoted[0] === "[" ? "]" : quoted[0];
      tokens.push(`word:${quoted.slice(1, -1).replaceAll(closing + closing, closing).toLowerCase()}`);
    } else if (match[3] !== undefined) {
      const token = match[3];
      tokens.push(`${/[A-Za-z_$]/.test(token[0]) ? "word" : /[0-9]/.test(token[0]) ? "number" : "symbol"}:${token.toLowerCase()}`);
    }
  }
  if (tokens.at(-1) === "symbol:;") tokens.pop();
  return JSON.stringify(tokens);
}

function tableDefinitionParts(sql: string): { prefix: string; clauses: string[]; suffix: string } {
  // Split only table-level commas, preserving the exact original declarations
  // for additional nullable columns. Quoted tokens and comments are opaque.
  const tokens = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[(),]/g;
  let depth = 0, start = -1, open = -1;
  const clauses: string[] = [];
  for (const match of sql.matchAll(tokens)) {
    if (match[0] === "(") {
      if (depth++ === 0) { open = match.index; start = open + 1; }
    } else if (match[0] === ")") {
      if (--depth === 0) {
        clauses.push(sql.slice(start, match.index));
        return { prefix: sql.slice(0, open + 1), clauses, suffix: sql.slice(match.index) };
      }
    } else if (match[0] === "," && depth === 1) {
      clauses.push(sql.slice(start, match.index));
      start = match.index + 1;
    }
  }
  throw new Error("Unsupported table definition.");
}

type TableColumn = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number };

function plainNullableExtraColumns(db: Db, table: string, actual: string, expected: string): string[] {
  const before = tableDefinitionParts(actual), canonical = tableDefinitionParts(expected);
  const baseNames = new Set(canonical.clauses.map(clause => (JSON.parse(normalizedTriggerSql(clause)) as string[])[0]));
  const columns = db.prepare(`PRAGMA table_xinfo("${table}")`).all() as TableColumn[];
  const extras: string[] = [];
  const retained = before.clauses.filter(clause => {
    const tokens = JSON.parse(normalizedTriggerSql(clause)) as string[];
    if (baseNames.has(tokens[0])) return true;
    const column = columns.find(candidate => `word:${candidate.name.toLowerCase()}` === tokens[0]);
    if (!column || column.hidden !== 0 || column.notnull !== 0 || column.pk !== 0
      || (column.dflt_value !== null && column.dflt_value.toUpperCase() !== "NULL")) {
      throw new Error(`Custom constraints or generated columns on ${table} require explicit review.`);
    }
    const type = column.type.toUpperCase();
    if (type !== "" && !["TEXT", "BLOB", "INTEGER", "REAL", "NUMERIC", "ANY"].includes(type)) {
      throw new Error(`Custom column type on ${table}.${column.name} requires explicit review.`);
    }
    const plain = [tokens[0], ...(type === "" ? [] : [`word:${type.toLowerCase()}`])];
    if (column.dflt_value !== null) plain.push("word:default", "word:null");
    if (JSON.stringify(tokens) !== JSON.stringify(plain)) {
      throw new Error(`Custom column declaration on ${table}.${column.name} requires explicit review.`);
    }
    extras.push(clause);
    return false;
  });
  if (normalizedTriggerSql(`${before.prefix}${retained.join(",")}${before.suffix}`) !== normalizedTriggerSql(expected)) {
    throw new Error(`Unexpected table definition for ${table}; custom constraints require explicit review.`);
  }
  return extras;
}

export function migrateQueueItemsToParking(db: Db): void {
  if (db.pragma("foreign_keys", { simple: true }) !== 0) {
    throw new Error("Queue-item rebuild requires foreign_keys disabled outside the destination transaction.");
  }
  const original = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='queue_items'").get() as { sql: string }).sql;
  const extras = plainNullableExtraColumns(db, "queue_items", original, QUEUE_ITEMS_18);
  const columns = db.prepare("PRAGMA table_xinfo(queue_items)").all() as TableColumn[];
  if (columns.some(column => ["parked_reason", "parked_by", "parked_at"].includes(column.name.toLowerCase()))) {
    throw new Error("Custom queue parking columns already exist and require explicit review.");
  }
  const rowid = ["rowid", "_rowid_", "oid"].find(name => !columns.some(column => column.name.toLowerCase() === name));
  if (!rowid) throw new Error("Cannot rebuild queue_items: every rowid alias is shadowed.");
  const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='queue_items' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name")
    .all() as { sql: string }[];
  // DROP TABLE removes its ANALYZE evidence. Preserve original statistics,
  // including rowids and STAT4 sample blobs, without recalculating them.
  const statistics = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('sqlite_stat1','sqlite_stat4')").all() as { name: string }[])
    .map(({ name }) => ({ name, rows: db.prepare(`SELECT rowid,* FROM ${name} ORDER BY rowid`).raw().safeIntegers().all() as unknown[][] }));
  const target = tableDefinitionParts(QUEUE_ITEMS_19.replace("CREATE TABLE queue_items", "CREATE TABLE __ledger_queue_items_schema19"));
  const firstConstraint = target.clauses.findIndex(clause => /^(?:word:(?:unique|check|foreign|primary|constraint))$/.test(
    (JSON.parse(normalizedTriggerSql(clause)) as string[])[0]));
  target.clauses.splice(firstConstraint, 0, ...extras);
  db.exec(`${target.prefix}${target.clauses.join(",")}${target.suffix}`);
  const names = [rowid, ...columns.map(column => column.name)].map(name => `"${name.replaceAll('"', '""')}"`).join(",");
  // The replacement has no custom triggers while rows are copied, so original
  // trigger side effects cannot run a second time.
  db.exec(`INSERT INTO __ledger_queue_items_schema19 (${names}) SELECT ${names} FROM queue_items;
    DROP TABLE queue_items;`);
  const legacyAlter = db.pragma("legacy_alter_table", { simple: true });
  try {
    // Custom views and unrelated triggers may reference the briefly absent
    // table. Preserve their SQL verbatim rather than ask ALTER to rewrite it.
    db.pragma("legacy_alter_table = ON");
    db.exec("ALTER TABLE __ledger_queue_items_schema19 RENAME TO queue_items");
  } finally {
    db.pragma(`legacy_alter_table = ${legacyAlter ? "ON" : "OFF"}`);
  }
  for (const object of objects) db.exec(object.sql);
  for (const table of statistics) {
    const columns = ["rowid", ...(db.prepare(`PRAGMA table_info(${table.name})`).all() as { name: string }[]).map(column => column.name)];
    const insert = db.prepare(`INSERT INTO ${table.name}(${columns.map(name => `"${name}"`).join(",")}) VALUES(${columns.map(() => "?").join(",")})`);
    db.exec(`DELETE FROM ${table.name}`);
    for (const row of table.rows) insert.run(...row);
  }
}

function assertSchema19Additions(db: Db, path: string): void {
  const definitions = new Map((db.prepare("SELECT name,sql FROM sqlite_schema WHERE type IN ('table','index') AND sql IS NOT NULL").all() as { name: string; sql: string }[])
    .map(object => [object.name, object.sql]));
  try {
    plainNullableExtraColumns(db, "queue_items", definitions.get("queue_items")!, QUEUE_ITEMS_19);
    const receipts = ADDITIONS_18_TO_19.match(/CREATE TABLE operation_receipts \([\s\S]*?\n  \);/)![0];
    plainNullableExtraColumns(db, "operation_receipts", definitions.get("operation_receipts")!, receipts);
    for (const table of ["projects", "project_ledgers", "project_links", "project_notes", "mcp_feedback", "mcp_feedback_history"]) {
      const expected = ADDITIONS_18_TO_19.match(new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?\\n  \\);`))![0];
      plainNullableExtraColumns(db, table, definitions.get(table)!, expected);
    }
    if ((db.prepare("PRAGMA table_xinfo(mcp_feedback)").all() as TableColumn[])
      .some(column => column.name.toLowerCase() === "rowid")) {
      throw new Error("mcp_feedback must not shadow the rowid used for feedback pagination.");
    }
    for (const [name, expected] of [
      ["idx_project_ledgers_ledger", "CREATE INDEX idx_project_ledgers_ledger ON project_ledgers(ledger_id, project_id)"],
      ["idx_project_links_child", "CREATE INDEX idx_project_links_child ON project_links(child_id, parent_id)"],
      ["idx_project_notes_order", "CREATE INDEX idx_project_notes_order ON project_notes(project_id, created_at, id)"],
    ]) {
      if (normalizedTriggerSql(definitions.get(name)!) !== normalizedTriggerSql(expected)) {
        throw new Error(`Unexpected definition for ${name}.`);
      }
    }
    if (normalizedTriggerSql(definitions.get("idx_attachments_hash")!) !== normalizedTriggerSql(
      "CREATE INDEX idx_attachments_hash ON attachments(ledger_id, content_hash, id)")) {
      throw new Error("Unexpected definition for idx_attachments_hash.");
    }
    if (normalizedTriggerSql(definitions.get("idx_queue_items_ready")!) !== normalizedTriggerSql(
      "CREATE INDEX idx_queue_items_ready ON queue_items(queue_id, state, seq)")) {
      throw new Error("Unexpected definition for idx_queue_items_ready.");
    }
    const metadata = (db.prepare("PRAGMA table_xinfo(attachments)").all() as TableColumn[]).find(column => column.name === "metadata_json")!;
    const metadataClause = tableDefinitionParts(definitions.get("attachments")!).clauses.find(clause =>
      (JSON.parse(normalizedTriggerSql(clause)) as string[])[0] === "word:metadata_json");
    if (metadata.type.toUpperCase() !== "TEXT" || metadata.notnull !== 0 || metadata.pk !== 0 || metadata.hidden !== 0 || metadata.dflt_value !== null) {
      throw new Error("Unexpected definition for attachments.metadata_json.");
    }
    if (!metadataClause || normalizedTriggerSql(metadataClause) !== normalizedTriggerSql("metadata_json TEXT")) {
      throw new Error("Unexpected declaration for attachments.metadata_json.");
    }
  } catch (error) {
    throw new Error(`Ledger database at "${path}" has invalid schema-19 additions.`, { cause: error });
  }
}

function triggerDefinitions(...sources: string[]): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const source of sources) {
    const pattern = /\bCREATE\s+TRIGGER\s+([A-Za-z_][A-Za-z0-9_]*)\b[\s\S]*?\bEND\s*;/gi;
    for (const match of source.matchAll(pattern)) definitions.set(match[1], normalizedTriggerSql(match[0]));
  }
  return definitions;
}

const EXPECTED_TRIGGER_DEFINITIONS = new Map<number, Map<string, string>>([
  [13, triggerDefinitions(SCHEMA)],
  [14, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14)],
  [15, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15)],
  [16, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15)],
  [17, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17)],
  [18, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18)],
  [19, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19)],
  [20, triggerDefinitions(SCHEMA, ADDITIONS_13_TO_14, ADDITIONS_14_TO_15, ADDITIONS_16_TO_17, ADDITIONS_17_TO_18, ADDITIONS_18_TO_19, ADDITIONS_19_TO_20)],
]);

// SQLite accepts trigger references to columns and tables that do not exist yet.
// Classify only the trigger header, failing closed if its syntax is unfamiliar.
function triggerCanUpdate(sql: string, columns: ReadonlySet<string>): boolean {
  try {
    const tokens = JSON.parse(normalizedTriggerSql(sql)) as string[];
    let i = 0;
    const take = (token: string) => tokens[i] === token && (++i > 0);
    const identifier = (token: string | undefined): string | undefined => {
      if (token?.startsWith("word:")) return token.slice(5);
      if (token?.startsWith("string:'") && token.endsWith("'")) return token.slice(8, -1).replaceAll("''", "'").toLowerCase();
      return undefined;
    };
    if (!take("word:create")) return true;
    if (!take("word:temp")) take("word:temporary");
    if (!take("word:trigger")) return true;
    if (take("word:if") && !(take("word:not") && take("word:exists"))) return true;
    if (identifier(tokens[i++]) === undefined) return true;
    if (take("symbol:.") && identifier(tokens[i++]) === undefined) return true;
    if (!take("word:before") && !take("word:after") && take("word:instead") && !take("word:of")) return true;
    if (take("word:insert") || take("word:delete")) return false;
    if (!take("word:update")) return true;
    if (!take("word:of")) return true;
    const changed = new Set<string>();
    do {
      const column = identifier(tokens[i++]);
      if (column === undefined) return true;
      changed.add(column);
    } while (take("symbol:,"));
    if (!take("word:on")) return true;
    return [...columns].some(column => changed.has(column));
  } catch { return true; }
}

export function assertUpgradeBackfillsSafe(db: Db, version: number): void {
  const affected = new Map<string, Set<string>>();
  const add = (table: string, column: string) => {
    const columns = affected.get(table) ?? new Set<string>();
    columns.add(column); affected.set(table, columns);
  };
  if (version <= 14 && db.prepare("SELECT 1 FROM bugs LIMIT 1").get()) add("bugs", "uid");
  if (version <= 15 && db.prepare("SELECT 1 FROM bugs WHERE duplicate_of IS NOT NULL LIMIT 1").get()) add("bugs", "duplicate_of_uid");
  if (version === 14 && db.prepare("SELECT 1 FROM bug_events LIMIT 1").get()) add("bug_events", "bug_uid");
  if (db.prepare("SELECT 1 FROM bug_notes LIMIT 1").get()) add("bug_notes", "note_id");
  const triggers = db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE type='trigger'").all() as { name: string; tbl_name: string; sql: string | null }[];
  for (const trigger of triggers) {
    const columns = affected.get(trigger.tbl_name.toLowerCase());
    if (!columns) continue;
    const owned = EXPECTED_TRIGGER_DEFINITIONS.get(version)?.get(trigger.name);
    if (owned && trigger.sql && normalizedTriggerSql(trigger.sql) === owned) continue;
    if (trigger.sql === null || triggerCanUpdate(trigger.sql, columns)) {
      throw new Error(`Cannot upgrade safely: custom trigger ${JSON.stringify(trigger.name)} on ${JSON.stringify(trigger.tbl_name)} can fire during a schema backfill. Preserve the source and review the trigger before retrying.`);
    }
  }
}

function assertOwnedTriggerDefinitions(
  objects: { type: string; name: string; sql: string | null }[],
  path: string,
  expectedVersion: number,
  requiredObjects: ReadonlyArray<readonly [string, string]>,
): void {
  const expected = EXPECTED_TRIGGER_DEFINITIONS.get(expectedVersion);
  const actual = new Map(objects.filter(object => object.type === "trigger").map(object => [object.name, object.sql]));
  for (const [, name] of requiredObjects.filter(([type]) => type === "trigger")) {
    const definition = expected?.get(name);
    if (definition === undefined) throw new Error(`Ledger build has no expected schema-${expectedVersion} definition for required trigger ${name}.`);
    try {
      if (typeof actual.get(name) !== "string" || normalizedTriggerSql(actual.get(name)!) !== definition) {
        throw new Error(`Ledger database at "${path}" has an unexpected definition for required trigger ${name}.`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Ledger database at")) throw error;
      throw new Error(`Ledger database at "${path}" has an unexpected definition for required trigger ${name}.`, { cause: error });
    }
  }
}

// The legacy sequence values are frozen evidence. Only duplicate_of_uid is an
// active edge after this migration; retaining the old column does not provide a
// fallback when a UID edge is absent.
export function migrateDuplicateEdgesToUid(db: Db): void {
  const columns = db.prepare("PRAGMA table_xinfo(bugs)").all() as {
    name: string; hidden: number; type: string; notnull: number; dflt_value: string | null; pk: number;
  }[];
  const generated = columns.filter(column => column.hidden === 2 || column.hidden === 3);
  if (generated.length > 0) {
    throw new Error(`Cannot migrate duplicate edges: generated columns on bugs require explicit review: ${generated.map(column => column.name).join(", ")}.`);
  }
  const definition = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='bugs'").get() as { sql: string }).sql;
  // Inline constraints and their autoindexes are part of the exempt table DDL.
  // Conservatively include comments and literals rather than parse arbitrary SQL.
  if ((definition.match(/\bduplicate_of\b/gi)?.length ?? 0) > 1) {
    throw new Error("Cannot migrate duplicate edges: additional duplicate_of references in the bugs table require manual review.");
  }
  const legacy = columns.find(column => column.name === "duplicate_of")!;
  if (legacy.type.toUpperCase() !== "INTEGER" || legacy.notnull !== 0 || legacy.dflt_value !== null || legacy.pk !== 0) {
    throw new Error("Cannot migrate duplicate edges: custom duplicate_of column properties require manual review.");
  }
  const autoindexes = (db.prepare("PRAGMA index_list(bugs)").all() as { name: string; origin: string }[])
    .filter(index => index.origin === "u" || index.origin === "pk");
  const keys = db.prepare("SELECT name,key FROM pragma_index_xinfo(?)");
  if (autoindexes.some(index => (keys.all(index.name) as { name: string | null; key: number }[])
    .some(key => key.key === 1 && key.name?.toLowerCase() === "duplicate_of"))) {
    throw new Error("Cannot migrate duplicate edges: an automatic duplicate_of index requires manual review.");
  }
  if ((db.prepare("PRAGMA foreign_key_list(bugs)").all() as { from: string }[])
    .some(key => key.from.toLowerCase() === "duplicate_of")) {
    throw new Error("Cannot migrate duplicate edges: a duplicate_of foreign key requires manual review.");
  }
  const bugs = db.prepare(`SELECT ledger_id, seq, uid, duplicate_of,
    typeof(seq) AS seq_type, typeof(duplicate_of) AS duplicate_type FROM bugs`).safeIntegers().all() as {
      ledger_id: string; seq: bigint; seq_type: string; uid: string | null;
      duplicate_of: unknown; duplicate_type: string;
    }[];
  const describeBug = (bug: typeof bugs[number]) => `ledger ${JSON.stringify(String(bug.ledger_id).slice(0, 120))} bug ${bug.seq}`;
  const identities = new Map<string, typeof bugs[number]>();
  const addresses = new Map<string, Map<bigint, string>>();
  for (const bug of bugs) {
    if (bug.seq_type !== "integer" || typeof bug.seq !== "bigint" || bug.seq < 1n || bug.seq > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Cannot migrate duplicate edges for ${describeBug(bug)}: the stored sequence is not a positive safe integer.`);
    }
    if (typeof bug.uid !== "string" || bug.uid.length === 0 || identities.has(bug.uid)) {
      throw new Error(`Cannot migrate duplicate edges for ${describeBug(bug)}: every bug must have a non-empty, unique text UID.`);
    }
    identities.set(bug.uid, bug);
    const ledger = addresses.get(bug.ledger_id) ?? new Map<bigint, string>();
    ledger.set(bug.seq, bug.uid);
    addresses.set(bug.ledger_id, ledger);
  }
  // Resolve the original direct edges independently of the SQL backfill. A
  // moved target keeps its stored UID, even when its current address differs.
  const expected = new Map<string, string | null>();
  for (const bug of bugs) {
    if (bug.duplicate_of === null) { expected.set(bug.uid!, null); continue; }
    if (bug.duplicate_type !== "integer" || typeof bug.duplicate_of !== "bigint"
      || bug.duplicate_of < 1n || bug.duplicate_of > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Cannot migrate duplicate edges for ${describeBug(bug)}: the legacy target is not a positive safe integer.`);
    }
    const target = addresses.get(bug.ledger_id)?.get(bug.duplicate_of);
    if (target === undefined) throw new Error(`Cannot migrate duplicate edges for ${describeBug(bug)}: legacy target ${bug.duplicate_of} does not exist in the same ledger.`);
    if (target === bug.uid) throw new Error(`Cannot migrate duplicate edges for ${describeBug(bug)}: the bug points to itself.`);
    expected.set(bug.uid!, target);
  }
  const complete = new Set<string>();
  for (const start of expected.keys()) {
    const visiting = new Set<string>();
    let current: string | null = start;
    while (current !== null && !complete.has(current)) {
      if (visiting.has(current)) throw new Error(`Cannot migrate duplicate edges: the legacy graph contains a cycle through ${describeBug(identities.get(current)!)}.`);
      visiting.add(current);
      current = expected.get(current)!;
    }
    for (const uid of visiting) complete.add(uid);
  }

  const schema = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE substr(name, 1, 7) != 'sqlite_' ORDER BY type, name`);
  const before = schema.all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  db.exec("ALTER TABLE bugs RENAME COLUMN duplicate_of TO legacy_duplicate_of_seq");
  const after = schema.all() as typeof before;
  const changed = new Set<string>();
  const original = new Map(before.map(object => [`${object.type}:${object.name}`, object]));
  for (const object of after) {
    const key = `${object.type}:${object.name}`;
    const old = original.get(key);
    if (!old || old.tbl_name !== object.tbl_name
      || (old.sql !== object.sql && !(object.type === "table" && object.name === "bugs"))) {
      changed.add(key);
    }
    original.delete(key);
  }
  for (const key of original.keys()) changed.add(key);
  if (changed.size > 0) {
    throw new Error(`Cannot rename the legacy duplicate column: other schema objects changed: ${[...changed].join(", ")}.`);
  }
  db.exec(`ALTER TABLE bugs ADD COLUMN duplicate_of_uid TEXT DEFAULT NULL REFERENCES bugs(uid);
    UPDATE bugs AS child SET duplicate_of_uid = (
      SELECT target.uid FROM bugs AS target
      WHERE target.ledger_id = child.ledger_id AND target.seq = child.legacy_duplicate_of_seq
    ) WHERE child.legacy_duplicate_of_seq IS NOT NULL;`);
  const actual = db.prepare("SELECT uid, duplicate_of_uid FROM bugs").all() as { uid: string; duplicate_of_uid: string | null }[];
  if (actual.length !== expected.size || actual.some(row => !expected.has(row.uid) || expected.get(row.uid) !== row.duplicate_of_uid)) {
    throw new Error("The migrated duplicate graph differs from the original direct UID edges.");
  }
}

const REQUIRED_SCHEMA_OBJECTS_13 = [
  ["table", "ledgers"],
  ["table", "bugs"],
  ["table", "bug_locations"],
  ["table", "bug_notes"],
  ["table", "edit_log"],
  ["table", "scan_targets"],
  ["table", "lists"],
  ["table", "list_items"],
  ["table", "work_events"],
  ["index", "idx_locations_path"],
  ["index", "idx_notes_bug"],
  ["index", "idx_edit_log_bug"],
  ["index", "idx_list_items_order"],
  ["index", "idx_lists_root_name"],
  ["index", "idx_lists_discovery"],
  ["index", "idx_work_events_list"],
  ["index", "idx_work_events_related_list"],
  ["index", "idx_work_events_subject"],
  ["trigger", "bugs_safe_seq_insert"],
  ["trigger", "bugs_safe_seq_update"],
] as const;

const REQUIRED_SCHEMA_OBJECTS_14 = [
  ...REQUIRED_SCHEMA_OBJECTS_13,
  ["table", "attachments"],
  ["table", "bug_events"],
  ["index", "idx_attachments_subject"],
  ["index", "idx_bug_events_ledger"],
  ["trigger", "bugs_filed_event"],
  ["trigger", "bugs_resolution_event"],
] as const;

const REQUIRED_SCHEMA_OBJECTS_15 = [
  ...REQUIRED_SCHEMA_OBJECTS_14,
  ["index", "idx_work_events_subject_global"],
  ["table", "ledger_notes"],
  ["table", "bug_move_aliases"],
  ["table", "record_links"],
  ["index", "idx_ledgers_bug_prefix"],
  ["index", "idx_bugs_uid"],
  ["index", "idx_bugs_public_id"],
  ["index", "idx_bug_events_uid"],
  ["index", "idx_ledger_notes_order"],
  ["index", "idx_bug_move_aliases_uid"],
  ["index", "idx_record_links_right"],
  ["trigger", "bugs_initialize_uid"],
] as const;

const REQUIRED_SCHEMA_OBJECTS_16 = [...REQUIRED_SCHEMA_OBJECTS_15] as const;

const REQUIRED_SCHEMA_OBJECTS_17 = [
  ...REQUIRED_SCHEMA_OBJECTS_16,
  ["table", "queues"],
  ["table", "queue_items"],
  ["table", "queue_claims"],
  ["index", "idx_queue_items_ready"],
] as const;

const REQUIRED_SCHEMA_OBJECTS_18 = [
  ...REQUIRED_SCHEMA_OBJECTS_17,
  ["table", "bug_references"],
  ["index", "idx_bug_references_target"],
] as const;

const REQUIRED_SCHEMA_OBJECTS_19 = [
  ...REQUIRED_SCHEMA_OBJECTS_18,
  ["table", "operation_receipts"],
  ["index", "idx_attachments_hash"],
  ["table", "projects"],
  ["table", "project_ledgers"],
  ["table", "project_links"],
  ["table", "project_notes"],
  ["index", "idx_project_ledgers_ledger"],
  ["index", "idx_project_links_child"],
  ["index", "idx_project_notes_order"],
  ["table", "mcp_feedback"],
  ["table", "mcp_feedback_history"],
] as const;

const REQUIRED_SCHEMA_OBJECTS = [
  ...REQUIRED_SCHEMA_OBJECTS_19,
  ["index", "idx_bug_notes_id"],
  ["trigger", "bug_notes_initialize_id"],
] as const;

type Identity = "empty" | "ledger";

function schemaMismatch(path: string, version: number, applicationId: number, expected = SCHEMA_VERSION): Error {
  const identified = applicationId === APPLICATION_ID;
  const label = identified ? "Ledger database" : "Database";
  let advice = "Preserve the file and its SQLite sidecars. Check the selected database and release.";
  if (!identified) advice = "Check LEDGER_DB. The application ID does not identify Ledger.";
  else if (expected === SCHEMA_VERSION && version > expected) {
    advice = "Keep the file. Use a Ledger release that supports this newer schema.";
  } else if (expected === SCHEMA_VERSION && version >= 13 && version < expected) {
    advice = "Stop writers and back up this older schema with a compatible release or SQLite's .backup to a new file. Verify the backup before upgrading. See the source checkout's scripts/upgrade-db.mjs --help.";
  }
  return Object.assign(new Error(`${label} at "${path}" has unsupported schema version ${version}. This check requires ${expected}. ${advice}`),
    { code: "LEDGER_SCHEMA_MISMATCH" });
}

function inspectIdentity(
  db: Db,
  path: string,
  expectedVersion = SCHEMA_VERSION,
  requiredObjects: ReadonlyArray<readonly [string, string]> = REQUIRED_SCHEMA_OBJECTS,
): Identity {
  const applicationId = db.pragma("application_id", { simple: true }) as number;
  const version = db.pragma("user_version", { simple: true }) as number;
  const objects = db.prepare<[], { type: string; name: string; sql: string | null }>(
    "SELECT type, name, sql FROM sqlite_schema WHERE substr(name, 1, 7) != 'sqlite_'",
  ).all();

  if (applicationId === 0 && version === 0) {
    if (objects.length === 0) return "empty";
    throw new Error(`Database at "${path}" is not empty and has no Ledger identity.`);
  }
  if (version !== expectedVersion) {
    throw schemaMismatch(path, version, applicationId, expectedVersion);
  }
  if (applicationId !== APPLICATION_ID) {
    throw new Error(
      `Database at "${path}" has application_id ${applicationId}, not Ledger application_id ${APPLICATION_ID}.`,
    );
  }

  const present = new Set(objects.map(({ type, name }) => `${type}:${name}`));
  const missing = requiredObjects
    .filter(([type, name]) => !present.has(`${type}:${name}`))
    .map(([type, name]) => `${type} ${name}`);
  if (missing.length > 0) {
    throw new Error(`Ledger database at "${path}" is missing required schema objects: ${missing.join(", ")}.`);
  }
  const requiredColumns: Record<string, string[]> = {
    ledgers: ["id", "project_key", "repo_path", "name", "tags", "status", "tree_commit", "tree_dirty", "creator_model", "created_at"],
    bugs: ["ledger_id", "seq", "title", "code_path", "invariant", "failure", "evidence", "reproduction", "smallest_safe_fix",
      "severity", "original_severity", "confidence", "categories", "tags", "false_positive_risk", "possible_duplicate_note",
      "reporter_actor", "reporter_model", "created_at", "verdict", "verdict_rationale", "counter_evidence", "verifier_actor",
      "verified_at", "resolution", "commit_hash", "resolution_reason", "resolver_actor", "resolved_at", "duplicate_of", "revision"],
    bug_locations: ["ledger_id", "bug_seq", "idx", "path", "start_line", "end_line", "excerpt", "truncated", "content_hash"],
    bug_notes: ["ledger_id", "bug_seq", "created_at", "actor", "text"],
    edit_log: ["ledger_id", "bug_seq", "at", "actor", "field", "old_value", "new_value", "forced", "reason"],
    scan_targets: ["ledger_id", "path", "added_at", "added_by", "done_at", "done_by", "assigned_to"],
    lists: ["id", "ledger_id", "name", "data_json", "assigned_to", "created_by", "parent_item_id", "created_at", "revision"],
    list_items: ["id", "list_id", "kind", "content", "data_json", "position", "status", "resolution_json", "assigned_to",
      "created_by", "created_at", "completed_by", "completed_at", "child_list_id"],
    work_events: ["id", "ledger_id", "list_id", "related_list_id", "subject_kind", "subject_id", "actor_id", "event_type",
      "old_value_json", "new_value_json", "created_at"],
  };
  if (expectedVersion >= 14) {
    requiredColumns.bugs.push("assigned_to", "work_state", "blocking_reason");
    requiredColumns.attachments = ["id", "ledger_id", "subject_kind", "subject_id", "name", "content", "char_length",
      "byte_length", "content_hash", "created_at", "created_by"];
    requiredColumns.bug_events = ["id", "ledger_id", "bug_seq", "event_type", "at", "actor_id", "old_resolution", "new_resolution"];
  }
  if (expectedVersion >= 15) {
    requiredColumns.ledgers.push("bug_prefix");
    requiredColumns.bugs.push("uid", "public_id");
    requiredColumns.bug_locations.push("file_hash");
    requiredColumns.bug_events.push("bug_uid");
    requiredColumns.list_items.push("tags");
    requiredColumns.ledger_notes = ["id", "ledger_id", "actor_id", "text", "created_at"];
    requiredColumns.bug_move_aliases = ["source_ledger_id", "alias_id", "source_seq", "bug_uid", "created_at", "actor_id"];
    requiredColumns.record_links = ["id", "left_kind", "left_id", "left_ledger_id", "right_kind", "right_id", "right_ledger_id", "actor_id", "created_at"];
  }
  if (expectedVersion >= 16) {
    requiredColumns.bugs = requiredColumns.bugs.filter(name => name !== "duplicate_of");
    requiredColumns.bugs.push("legacy_duplicate_of_seq", "duplicate_of_uid");
  }
  if (expectedVersion >= 17) {
    requiredColumns.queues = ["id", "ledger_id", "name", "mode", "created_by", "created_at", "revision"];
    requiredColumns.queue_items = ["id", "queue_id", "seq", "content", "data_json", "reference_kind", "reference_id",
      "reference_ledger_id", "enqueued_by", "created_at", "enqueue_request_id", "enqueue_payload", "state",
      "active_claim_id", "completed_by", "completed_at"];
    requiredColumns.queue_claims = ["id", "queue_id", "request_id", "actor_id", "item_id", "state", "reserved_at",
      "finished_at", "finished_by"];
  }
  if (expectedVersion >= 18) {
    requiredColumns.bug_references = ["id", "source_bug_uid", "target_bug_uid", "actor_id", "created_at"];
  }
  if (expectedVersion >= 19) {
    requiredColumns.queue_items.push("parked_reason", "parked_by", "parked_at");
    requiredColumns.attachments.push("metadata_json");
    requiredColumns.operation_receipts = ["ledger_id", "operation", "request_id", "actor_id", "payload_hash", "result_json", "created_at"];
    requiredColumns.projects = ["id", "project_key", "name", "description", "created_by", "creator_model", "created_at", "updated_at", "revision"];
    requiredColumns.project_ledgers = ["project_id", "ledger_id", "linked_by", "linked_at"];
    requiredColumns.project_links = ["parent_id", "child_id", "linked_by", "linked_at"];
    requiredColumns.project_notes = ["id", "project_id", "actor_id", "model", "text", "created_at"];
    requiredColumns.mcp_feedback = ["id", "request_id", "actor_id", "model", "kind", "title", "description", "tool_name", "observed", "expected",
      "steps_json", "context_json", "status", "revision", "server_version", "server_schema", "server_commit", "server_built_at", "created_at", "updated_at", "payload_hash"];
    requiredColumns.mcp_feedback_history = ["id", "feedback_id", "at", "actor_id", "model", "old_status", "new_status", "reason", "revision_after"];
  }
  if (expectedVersion >= 20) {
    requiredColumns.bug_notes.push("note_id");
    requiredColumns.bug_locations.push("metadata_only");
  }
  for (const [table, names] of Object.entries(requiredColumns)) {
    const columns = new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(column => column.name));
    const absent = names.filter(name => !columns.has(name));
    if (absent.length > 0) throw new Error(`Ledger database at "${path}" is missing required schema columns in ${table}: ${absent.join(", ")}.`);
  }
  assertOwnedTriggerDefinitions(objects, path, expectedVersion, requiredObjects);
  if (expectedVersion >= 16) assertUidEdgeSchema(db, path);
  if (expectedVersion >= 19) assertSchema19Additions(db, path);
  if (expectedVersion >= 20) {
    const notesLayout = db.prepare("PRAGMA main.table_list(bug_notes)").get() as { type: string; wr: number } | undefined;
    const index = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='idx_bug_notes_id'").pluck().get();
    const shadowsRowid = (db.prepare("PRAGMA table_xinfo(bug_notes)").all() as TableColumn[])
      .some(column => column.name.toLowerCase() === "rowid");
    if (notesLayout?.type !== "table" || notesLayout.wr !== 0 || shadowsRowid
      || typeof index !== "string" || normalizedTriggerSql(index) !== normalizedTriggerSql(
      "CREATE UNIQUE INDEX idx_bug_notes_id ON bug_notes(note_id)")) {
      throw new Error(`Ledger database at "${path}" has invalid bug-note identity storage.`);
    }
  }
  return "ledger";
}

function assertUidEdgeSchema(db: Db, path: string): void {
  const columns = db.prepare("PRAGMA table_xinfo(bugs)").all() as { name: string; type: string; notnull: number; dflt_value: string | null }[];
  if (columns.some(column => column.name === "duplicate_of")) {
    throw new Error(`Ledger database at "${path}" still has the active legacy bugs.duplicate_of column.`);
  }
  const uid = columns.find(column => column.name === "uid")!;
  const edge = columns.find(column => column.name === "duplicate_of_uid")!;
  if (uid.type.toUpperCase() !== "TEXT" || edge.type.toUpperCase() !== "TEXT" || edge.notnull !== 0
    || (edge.dflt_value !== null && edge.dflt_value.toUpperCase() !== "NULL")) {
    throw new Error(`Ledger database at "${path}" has an invalid UID identity or nullable duplicate_of_uid column.`);
  }
  const foreignKeys = db.prepare("PRAGMA foreign_key_list(bugs)").all() as {
    id: number; seq: number; table: string; from: string; to: string; on_update: string; on_delete: string;
  }[];
  const edges = foreignKeys.filter(key => key.from === "duplicate_of_uid");
  if (edges.length !== 1 || edges[0].table !== "bugs" || edges[0].to !== "uid" || edges[0].seq !== 0
    || foreignKeys.filter(key => key.id === edges[0].id).length !== 1
    || edges[0].on_update !== "NO ACTION" || edges[0].on_delete !== "NO ACTION") {
    throw new Error(`Ledger database at "${path}" is missing the explicit duplicate_of_uid foreign key to bugs(uid).`);
  }
  const index = (db.prepare("PRAGMA index_list(bugs)").all() as { name: string; unique: number; partial: number }[])
    .find(candidate => candidate.name === "idx_bugs_uid");
  const keys = (db.prepare("PRAGMA index_xinfo(idx_bugs_uid)").all() as { name: string | null; coll: string; key: number }[])
    .filter(column => column.key === 1);
  if (!index || index.unique !== 1 || index.partial !== 0 || keys.length !== 1 || keys[0].name !== "uid" || keys[0].coll !== "BINARY") {
    throw new Error(`Ledger database at "${path}" requires a unique, non-partial idx_bugs_uid index on bugs(uid).`);
  }
  const enabled = db.pragma("foreign_keys", { simple: true }) === 1;
  if (!enabled && db.inTransaction) {
    throw new Error(`Ledger database at "${path}" cannot verify the UID foreign key inside a transaction with foreign_keys disabled.`);
  }
  try {
    if (!enabled) db.pragma("foreign_keys = ON");
    // Preparation resolves parent-key compatibility, including the UID column's
    // declared collation. Do not execute DML or scan stored bug rows at startup.
    db.prepare("EXPLAIN UPDATE bugs SET duplicate_of_uid=? WHERE ledger_id=? AND seq=?");
  } catch (error) {
    throw new Error(`Ledger database at "${path}" has an unusable duplicate_of_uid foreign key.`, { cause: error });
  } finally {
    if (!enabled) db.pragma("foreign_keys = OFF");
  }
}

export function assertSchema13(db: Db, path: string): void {
  if (inspectIdentity(db, path, 13, REQUIRED_SCHEMA_OBJECTS_13) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-13 Ledger database.`);
  }
}

export function assertSchema14(db: Db, path: string): void {
  if (inspectIdentity(db, path, 14, REQUIRED_SCHEMA_OBJECTS_14) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-14 Ledger database.`);
  }
}

export function assertSchema15(db: Db, path: string): void {
  if (inspectIdentity(db, path, 15, REQUIRED_SCHEMA_OBJECTS_15) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-15 Ledger database.`);
  }
}

export function assertSchema16(db: Db, path: string): void {
  if (inspectIdentity(db, path, 16, REQUIRED_SCHEMA_OBJECTS_16) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-16 Ledger database.`);
  }
}

export function assertSchema17(db: Db, path: string): void {
  if (inspectIdentity(db, path, 17, REQUIRED_SCHEMA_OBJECTS_17) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-17 Ledger database.`);
  }
}

export function assertSchema18(db: Db, path: string): void {
  if (inspectIdentity(db, path, 18, REQUIRED_SCHEMA_OBJECTS_18) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-18 Ledger database.`);
  }
}

export function assertSchema19(db: Db, path: string): void {
  if (inspectIdentity(db, path, 19, REQUIRED_SCHEMA_OBJECTS_19) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-19 Ledger database.`);
  }
}

export function assertCurrentSchema(db: Db, path: string): void {
  if (inspectIdentity(db, path) !== "ledger") {
    throw new Error(`Database at "${path}" is empty and is not an initialized schema-${SCHEMA_VERSION} Ledger database.`);
  }
}

type HeaderIdentity = "empty" | { applicationId: number; version: number };

class DatabaseFileHelperError extends Error {
  constructor(
    readonly kind: string,
    readonly index: number,
    readonly errno: number,
    message: string,
    options?: ErrorOptions,
  ) { super(message, options); }
}

function runDatabaseFileHelper(args: string[]): Buffer {
  const helper = nativeHelperPath("db-file-helper");
  const result = spawnSync(helper, ["1", ...args], {
    encoding: null,
    timeout: 5000,
    maxBuffer: 4096,
  });
  if (result.error || result.signal !== null || result.status !== 0) {
    const repair = `Check ${JSON.stringify(helper)}. Run bug-ledger-mcp build-native using the full path to the affected release's CLI, or npm run build in a source checkout.`;
    if (result.error) {
      throw new Error(`The native database file helper is missing, incompatible, or did not finish. ${repair}`, { cause: result.error });
    }
    const detail = result.stderr?.toString("utf8").trim() ?? "";
    const parsed = /^([A-Z_]+):([0-9]+):([0-9]+)$/.exec(detail);
    if (parsed) {
      const [, kind, index, errno] = parsed;
      throw new DatabaseFileHelperError(kind, Number(index), Number(errno),
        `Native database file helper failed: ${detail}.`);
    }
    throw new Error(`Native database file helper failed${result.signal ? ` with signal ${result.signal}` : ` with status ${result.status}`}. ${repair}`);
  }
  if ((result.stderr?.length ?? 0) !== 0) {
    throw new Error("Native database file helper returned unexpected diagnostic output.");
  }
  return result.stdout ?? Buffer.alloc(0);
}

function readHeaderIdentity(path: string): HeaderIdentity {
  try {
    const header = runDatabaseFileHelper(["read-header", path]);
    if (header.length === 0) return "empty";
    if (header.length < 100 || header.subarray(0, 16).toString("binary") !== "SQLite format 3\0") {
      throw new Error(`Database at "${path}" is not a valid SQLite database.`);
    }
    // SQLite's file header stores 32-bit big-endian user_version at byte 60 and
    // application_id at byte 68.
    return { version: header.readUInt32BE(60), applicationId: header.readUInt32BE(68) };
  } catch (error) {
    if (!(error instanceof DatabaseFileHelperError)) throw error;
    if (error.kind === "NOT_REGULAR") throw new Error(`Database at "${path}" must be a regular file.`, { cause: error });
    if (error.kind === "MULTIPLE_LINKS") {
      throw new Error(`Database at "${path}" has multiple hard links. Stop all writers and inspect the database and its sidecars before proceeding; different names can use different WALs.`, { cause: error });
    }
    throw new Error(`Cannot safely inspect database at "${path}" (${error.kind}, errno ${error.errno}).`, { cause: error });
  }
}

function existingSidecar(path: string): string | undefined {
  return SQLITE_SIDECAR_SUFFIXES.map(suffix => `${path}${suffix}`).find(pathEntry);
}

function orphanedSidecar(path: string, sidecar: string): Error {
  return new Error(`Ledger database at "${path}" is missing or empty and has a SQLite sidecar at "${sidecar}". Preserve these files for recovery.`);
}

function inspectExisting(path: string, allowInitialization: boolean): void {
  let header = readHeaderIdentity(path);
  if (header === "empty" && allowInitialization) {
    // A parallel first startup may briefly have an empty main file and a
    // rollback journal. Give it time to finish without opening either file.
    for (let attempt = 0; header === "empty"; attempt++) {
      const sidecar = existingSidecar(path);
      if (sidecar === undefined) break;
      header = readHeaderIdentity(path);
      if (header !== "empty") break;
      if (attempt >= 80 || !sidecar.endsWith("-journal")) throw orphanedSidecar(path, sidecar);
      sleepSync(25);
    }
  }
  if (header !== "empty") {
    if (header.version !== 0 && header.version !== SCHEMA_VERSION) {
      throw schemaMismatch(path, header.version, header.applicationId);
    }
    if (header.applicationId !== 0 && header.applicationId !== APPLICATION_ID) {
      throw new Error(
        `Database at "${path}" has application_id ${header.applicationId}, not Ledger application_id ${APPLICATION_ID}.`,
      );
    }
    if (header.version === SCHEMA_VERSION && header.applicationId !== APPLICATION_ID) {
      throw new Error(
        `Database at "${path}" has application_id ${header.applicationId}, not Ledger application_id ${APPLICATION_ID}.`,
      );
    }
  }

  if (header === "empty") {
    if (allowInitialization) return;
    throw new Error(`Database at "${path}" is empty and is not an initialized Ledger database.`);
  }

  let preview: Db | undefined;
  try {
    preview = connectSqlite(path, { readonly: true, fileMustExist: true });
    const identity = inspectIdentity(preview, path);
    if (identity === "empty" && !allowInitialization) {
      throw new Error(`Database at "${path}" is empty and is not an initialized Ledger database.`);
    }
  } finally {
    preview?.close();
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function walWithRetry(db: Db, attempts = 80, delayMs = 25): void {
  for (let i = 1; ; i++) {
    try {
      const mode = db.pragma("journal_mode = WAL", { simple: true });
      if (String(mode).toLowerCase() !== "wal") {
        throw new Error(`SQLite refused WAL mode; effective journal_mode is "${String(mode)}".`);
      }
      return;
    } catch (e) {
      const code = (e as Error & { code?: string }).code;
      if (sqliteLockKind(code) !== "busy" || i >= attempts) throw e;
      sleepSync(delayMs);
    }
  }
}

function secureFiles(paths: string[]): void {
  const files: { path: string; dev: bigint; ino: bigint }[] = [];
  for (const path of paths) {
    let before;
    try { before = lstatSync(path, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!before.isFile()) throw new Error(`Ledger database file is not a regular file: "${path}".`);
    files.push({ path, dev: before.dev, ino: before.ino });
  }
  if (files.length === 0) return;
  try {
    runDatabaseFileHelper(["secure", ...files.flatMap(file => [file.path, file.dev.toString(), file.ino.toString()])]);
  } catch (error) {
    if (!(error instanceof DatabaseFileHelperError)) throw error;
    const file = files[error.index];
    if (file === undefined) throw error;
    if (["OPEN", "STAT", "CHANGED"].includes(error.kind)) {
      throw new Error(`Ledger database file changed while setting permissions: "${file.path}".`, { cause: error });
    }
    throw new Error(`Cannot secure Ledger database file "${file.path}" (${error.kind}, errno ${error.errno}).`, { cause: error });
  }
}

function initializeOrVerify(db: Db, path: string, allowInitialization: boolean): void {
  if (!allowInitialization) {
    // Existing-only startup never initializes. Verify the selected connection in
    // a consistent read snapshot without blocking behind an ordinary WAL writer.
    db.transaction(() => {
      if (inspectIdentity(db, path) !== "ledger") {
        throw new Error(`Database at "${path}" is empty and is not an initialized Ledger database.`);
      }
    }).deferred();
    return;
  }
  // The identity is re-read under the write lock so simultaneous first opens
  // cannot both initialize, and a file replaced after preflight is rejected.
  db.transaction(() => {
    const identity = inspectIdentity(db, path);
    if (identity === "ledger") return;
    if (!allowInitialization) {
      throw new Error(`Database at "${path}" is empty and is not an initialized Ledger database.`);
    }
    db.exec(SCHEMA);
    db.exec(ADDITIONS_13_TO_14);
    db.exec(ADDITIONS_14_TO_15);
    migrateDuplicateEdgesToUid(db);
    db.exec(ADDITIONS_16_TO_17.replace(QUEUE_ITEMS_18, QUEUE_ITEMS_19));
    db.exec(ADDITIONS_17_TO_18);
    db.exec(ADDITIONS_18_TO_19);
    db.exec(ADDITIONS_19_TO_20);
    db.pragma(`application_id = ${APPLICATION_ID}`);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    inspectIdentity(db, path);
  }).immediate();
}

function ensureSearchIndexes(db: Db): void {
  // Optional on older databases. Retry missing indexes at the next open if busy.
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?");
  for (const [name, definition] of Object.entries({
    idx_list_items_search: "list_items(created_at, id, list_id, kind, status, content)",
    idx_list_items_scoped: "list_items(list_id, kind, created_at, id, status)",
    idx_queue_items_reference: "queue_items(reference_kind, reference_id) WHERE reference_kind IS NOT NULL",
    idx_bugs_duplicate_target: "bugs(duplicate_of_uid, uid) WHERE duplicate_of_uid IS NOT NULL",
  })) {
    if (exists.get(name)) continue;
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${definition}`);
    } catch (error) {
      if (!(error instanceof Database.SqliteError)) throw error;
    }
  }
}

function configureConnection(db: Db, path: string): void {
  // Journal-mode transitions need an exclusive lock that SQLite acquires
  // without consulting the busy handler, so use a bounded retry.
  walWithRetry(db);
  // Sync each WAL commit so acknowledged findings survive a system crash or
  // power loss when the filesystem and device honor synchronization requests.
  db.pragma("synchronous = FULL");
  // Legacy tags retain their original bytes. Filter by the same Unicode-aware
  // identity used by canonicalTags without rewriting those stored values.
  db.function("ledger_normalize_tag", { deterministic: true }, (value: unknown) =>
    typeof value === "string" ? normalizeTag(value) : null);
  // Historical attachment owners can use any spelling accepted by parseBugId.
  db.function("ledger_attachment_bug_seq", { deterministic: true }, (value: unknown) => {
    if (typeof value !== "string") return null;
    try { return parseBugId(value); } catch { return null; }
  });
  db.function("ledger_timestamp_millis", { deterministic: true },
    (value: unknown, field: unknown, ledgerId: unknown, recordId: unknown) =>
      storedTimestampMillis(value, typeof field === "string" ? field : "timestamp", {
        ledger_id: ledgerId, record_id: recordId,
      }));
  registerTimestampSortKey(db);
  // POSIX locks are process-scoped: opening and closing these in this process
  // would release SQLite's locks without updating SQLite's internal state.
  secureFiles([path, `${path}-wal`, `${path}-shm`]);
}

export function openDb(
  path: string = defaultDbPath(),
  options: { initialize?: boolean } = {},
): Db {
  const dbPath = canonicalDbPath(path);
  const allowInitialization = options.initialize !== false;
  let db: Db | undefined;
  let guard: DatabaseGuard | undefined;
  let configUmask: number | undefined;
  try {
    if (existsSync(dbPath)) {
      guard = acquireDatabaseGuard(dbPath);
      inspectExisting(dbPath, allowInitialization);
    } else {
      if (!allowInitialization) {
        throw Object.assign(new Error(`Ledger database does not exist at "${dbPath}".`), { code: "LEDGER_DATABASE_MISSING" });
      }
      const sidecar = existingSidecar(dbPath);
      if (sidecar !== undefined) {
        // The main file may have appeared since the preceding existence check.
        if (!existsSync(dbPath)) throw orphanedSidecar(dbPath, sidecar);
        guard = acquireDatabaseGuard(dbPath);
        inspectExisting(dbPath, allowInitialization);
      }
    }
    // Check lock prerequisites before SQLite creates an empty file that
    // setup would refuse on retry. The inode still needs locking below.
    if (!guard) {
      loadNativeFileLock();
      accessSync(guardDirectory(), constants.W_OK | constants.X_OK);
    }
    const creationUmask = process.umask(0o077);
    try {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      db = connectSqlite(dbPath, { fileMustExist: !allowInitialization });
    } finally { process.umask(creationUmask); }
    // A fresh SQLite file has no inode before the constructor. Guard it before
    // executing any SQL or configuring WAL; existing files were guarded above.
    guard ??= acquireDatabaseGuard(dbPath);
    guard.assertPath();
    const connection = db, retained = guard, close = db.close.bind(db);
    let registered = true;
    openLedgerDatabasePaths.set(dbPath, (openLedgerDatabasePaths.get(dbPath) ?? 0) + 1);
    db.close = () => {
      try { return close(); }
      finally {
        if (!connection.open && registered) {
          registered = false;
          if (configUmask !== undefined) { process.umask(configUmask); configUmask = undefined; }
          const count = openLedgerDatabasePaths.get(dbPath)!;
          if (count === 1) openLedgerDatabasePaths.delete(dbPath);
          else openLedgerDatabasePaths.set(dbPath, count - 1);
          retained.release();
        }
      }
    };
    configUmask = process.umask(0o077);
    // Set connection-only policies before taking the initialization lock:
    // foreign_keys cannot be enabled from inside that transaction.
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    initializeOrVerify(db, dbPath, allowInitialization);
    configureConnection(db, dbPath);
    ensureSearchIndexes(db);
    return db;
  } catch (e) {
    db?.close();
    if (!db?.open) guard?.release();
    throw e;
  } finally {
    if (configUmask !== undefined) { process.umask(configUmask); configUmask = undefined; }
  }
}
