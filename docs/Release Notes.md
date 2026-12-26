# Release Notes

## Next release

- The package no longer bundles its dependencies. npm installs the MCP SDK,
  better-sqlite3, jsonc-parser and zod at install time, pinned to the exact
  versions Ledger is tested with (1.32.2, 13.2.0, 3.3.1 and 4.6.7). The
  package drops from 18.6 MB to 3.4 MB. Installing now needs access to the
  npm registry, as for any npm package.

## 0.7.0

- `assign_bugs` gives many bugs one assignee or work state in one call.
- `get_mcp_feedback` reads a ticket by a unique start of its id.
- `report_bug` with `blind_review` keeps other reports on the same file out
  of the reply.
- `resolve_bug` can judge a pending bug and close it in one call.
- Report text of several bugs in one call; `search_bugs` takes a sort order.
- `tag_cloud` narrows by `project_key`, verdict, directory and file.
- `hotspots` counts distinct fixes per place, adds filing days and a verdict
  filter, and says what its default filters hide.
- Clearer wording in several tool replies, tested with readers.
- Gemini CLI is no longer a setup client. Antigravity is unchanged.
- `upgrade` keeps a busy client's other settings.
- `backup` keeps only the newest verified backup it made. It never removes
  anything else in the backup folder.

## 0.6.0

- History is kept for bug decisions, task changes and notes across
  sessions; stale writes are refused instead of overwriting newer ones.
- Bug decisions are guarded against evidence that arrived after the reader
  last looked, and paged evidence reviews are guarded the same way.
- Retry-safe notes on tasks, queue entries and MCP feedback.
- Search covers follow-up notes, historical fixes, later evidence, queue
  references and task data.
- Writes and backups are protected, startup is probed, and project parents
  are listed.
- Direct queue reads; pending scan files can be assigned.
- The tool guide and the technical reference match the served workflows.

## 0.5.0

- The selected database is verified before a client is registered or
  switched, and a second database is refused before it is created.
- Setup checks its inputs before creating a database, survives Node
  upgrades and names every client to update.
- Searches earlier decisions across selected bugs and tasks.
- Runs on older Linux with a SQLite module compiled for glibc 2.28, and
  names the fix when it cannot start on a Linux system.

## 0.4.0

- Catch-up search, queue batches and results, and task editing.
- A project heatmap, moved-code detection and bug re-anchoring.
- Multi-term search, search filters, Git file listing and parameter hints.
- Database uploads are refused; stored project keys must match.
- Agents are steered to a location check before filing a bug.
- Four tools renamed and their text reworded after reader tests.

## 0.3.0

- First public release: a shared, evidence-checked bug ledger for AI coding
  agents over MCP. Claude Code, Codex, Antigravity, opencode and other local
  MCP clients file, review and fix findings in one SQLite database on the
  same machine.
