import type Database from "better-sqlite3";

/**
 * Add a column the way an older SQLite's ALTER TABLE ADD COLUMN did.
 *
 * SQLite 3.54 refuses ADD COLUMN for the names rowid, _rowid_ and oid, but database files written by
 * older versions can contain such columns, and the tests need them to cover shadowed rowid aliases.
 * ADD COLUMN only appends the definition to the stored CREATE TABLE text; existing rows read the
 * default. This does the same through writable_schema, which needs better-sqlite3's unsafe mode
 * because its default defensive mode forbids writing the schema table.
 */
export function addLegacyColumn(db: Database.Database, table: string, definition: string): void {
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").pluck().get(table) as string | undefined;
  if (!sql) throw new Error(`addLegacyColumn: no table ${table}`);
  const end = columnsEnd(sql);
  const version = db.pragma("schema_version", { simple: true }) as number;
  db.unsafeMode(true);
  try {
    db.pragma("writable_schema = ON");
    db.prepare("UPDATE sqlite_schema SET sql=? WHERE type='table' AND name=?").run(`${sql.slice(0, end)}, ${definition}${sql.slice(end)}`, table);
    // A new schema version makes this and every other connection reload the edited schema.
    db.pragma(`schema_version = ${version + 1}`);
  } finally {
    db.pragma("writable_schema = OFF");
    db.unsafeMode(false);
  }
  if (db.pragma("integrity_check", { simple: true }) !== "ok") throw new Error(`addLegacyColumn: ${table} failed integrity_check`);
}

/** Where ADD COLUMN inserts: after the last column definition, before any table constraint. */
function columnsEnd(sql: string): number {
  const items: { start: number; comma: number }[] = [];
  let depth = 0, quote = "", start = -1;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "[") quote = "]";
    else if (c === "(") { if (++depth === 1) start = i + 1; }
    else if (c === ")") { if (--depth === 0) { items.push({ start, comma: i }); break; } }
    else if (c === "," && depth === 1) { items.push({ start, comma: i }); start = i + 1; }
  }
  const constraint = /^\s*(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)\b/i;
  const first = items.findIndex(item => constraint.test(sql.slice(item.start)));
  if (first === 0 || items.length === 0) throw new Error("addLegacyColumn: unsupported CREATE TABLE text");
  return first < 0 ? items[items.length - 1].comma : items[first - 1].comma;
}
