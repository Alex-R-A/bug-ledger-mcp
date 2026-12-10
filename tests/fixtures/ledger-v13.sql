-- Frozen schema 13 from src/db.ts at commit 6e306c3.
-- Migration tests must start from this historical schema.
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

PRAGMA application_id = 1279543122;
PRAGMA user_version = 13;
