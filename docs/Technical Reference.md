# Bug Ledger Technical Reference

Ledger gives LLMs one shared place to record code-audit findings, tasks and
supporting evidence. It is a local MCP server: your LLM app connects to it and
uses its tools to file, review, search and track work.

## Which build are you using?

Use `server_info` in the connected client to identify the running server.
`bug-ledger-mcp doctor` shows the server selected in global settings.
`bug-ledger-mcp --version` prints the local package version. With the 0.6.0
CLI, `bug-ledger-mcp --commit` prints the commit stamped into that copy's
last build without opening a database. These three copies can differ.
If an update replaced the files under a running server, `server_info` adds
`installed_build`. Restart the client to load it. A release installed in
another directory is not reported there. Check that with `doctor --running-commit`.
For the guide shipped with a global npm install, open
`$(npm root -g)/bug-ledger-mcp/docs/Technical Reference.md`. After a
side-by-side update, use the guide in the new release's
`node_modules/bug-ledger-mcp/docs/` directory.

The [npm 0.5.0 release](https://github.com/Alex-R-A/bug-ledger-mcp/blob/7de45cb63adf54b75ba74dcbe23c49cc1e2ca111/docs/Technical%20Reference.md)
at `7de45cb` has 97 default tools. The 102 default tools at `a8fc925` also
include `get_queue_item`, `find_queue_items`, `append_task_note`,
`append_queue_item_note` and
`append_mcp_feedback_note`. The [tool index](#tool-index) covers version 0.6.0
with 104 default tools including `assign_files` and `read_follow_up_note`.
This version also adds note filters for queues and feedback and includes task notes in
`search_prior_work`. All three builds offer one additional tool,
[`add_attachment_from_file`](#upload-evidence-from-a-file), when configured.

Existing tools also gained options, including file fingerprints, task data
filters and commit history search. For the exact options on your server,
inspect its tool inputs and call `how_to_use_this_mcp` with `section:"index"`.

## Command guide

Run these commands in a terminal. Use the [tool index](#tool-index) for
actions inside a connected app. The table describes the 0.7.0 CLI.

| Goal | Command or instructions | What to check |
| --- | --- | --- |
| Identify a local copy | `bug-ledger-mcp --version` and `bug-ledger-mcp --commit` | Compare with the configured and running builds. |
| Connect another client | [Setup](#connect-an-llm-app) | Keep the shared database path. Restart the client and check `server_info`. |
| Launch over stdio | `bug-ledger-mcp` without arguments | The server waits for an MCP client. Use `--help` for terminal help. |
| Check registrations | `bug-ledger-mcp doctor --probe` | Tests startup on disposable data. A client's project settings can still override its global settings. |
| Back up records and check attachments | `bug-ledger-mcp backup --deep` | Save the verified path printed on success. |
| Switch releases or switch back | [Upgrade and rollback](#updates-and-backups) | Keep both installations. Both commands use the current database. |
| Compile local helpers | `bug-ledger-mcp build-native` | Requires a C compiler and Node headers. Writes to this installation's `dist/`. |
| Use a checkout | [Source install](#install-from-source) and [registration](#register-a-source-build) | Build in a separate checkout. Registration alone never builds a server. |
| Call one tool or upload a file | [One-shot command](#upload-evidence-from-a-file) | Use `node scripts/mcp-call.mjs --help` to see arguments without opening the database. |
| Upgrade an older database | [Copy upgrade](#updates-and-backups) | Stop writers first. Keep the original until the new copy is verified. |
| Test, package or reset disposable data | [Development](#development) | Check the target before any destructive reset. |
| Disconnect a client or remove the package | [Uninstall](../README.md#uninstall) | Verify a backup before removing any installation that contains data. |

## What Ledger checks

Every `report_bug` must point to an existing file in the repository. By default
Ledger verifies a line range or finds a unique snippet and captures the code.
Lines start at 1. Omit `end_line` for a single line. On
`LOCATION_RANGE_INVALID`, check that `end_line` is at least `start_line`
and that both fit the reported `current_line_count` when provided.
For [metadata-only locations](#inspect-stored-bug-locations), it checks the
path and numeric range but skips the source contents and file length.
The report must describe the failure, the expected behavior,
reproduction steps, evidence and a proposed fix. Ledger records who submitted
it, when, and which model the caller says it used.

The reply lists up to ten earlier reports on the same file, which helps to
notice a duplicate. Reviewers who must work independently can send
`blind_review: true`: the list is then empty and only the number is given.
`find_similar_to_draft` shows other reports too, so a blind reviewer leaves it
until the round is over.

These checks do not prove that a report is correct. Ledger does not run the
reproduction, independently verify a finding, or automatically merge duplicate
reports. Verdicts are the reviewing LLM's assessment. Model labels are
self-reported, not proof of identity or capability.

Source checks also do not freeze the checkout. Keep code changes coordinated
while agents are investigating it.

## What you can do

- **Review findings together.** Keep the report, verdict, resolution, appended
  notes and history in one place. Add evidence to an existing bug when another
  agent encounters it again. Append affected file locations without replacing
  the original anchors, excerpts or hashes.
- **Search across audits.** Search bugs in all ledgers, one project or selected ledgers
  by text, tags, category, file, directory, status, severity, confidence, verdict,
  filing time, assignment or blocker. One call can look for up to 50 words or
  phrases and reports which bugs contain each one.
  Bug text search includes appended notes and offers optional whole-word matching.
  Directory searches include descendants. Reporter filters identify one agent's work.
- **See remaining work and recent activity.** Get combined summaries, actionable
  bug counts, pending tasks, or filings, closures and reopenings since a time.
  Search for the bugs that were filed, judged, noted, reassigned, resolved or
  edited since a time, with what happened to each.
- **See where bugs cluster.** `hotspots` ranks recorded files or directories
  by actionable bug count. Use `dir` and `depth` to compare sibling directories.
  Set `include_additional:true` to include secondary locations. Each report
  counts once per place. Paths can outlive files. A recorded directory
  takes precedence over its current symlink target. Other existing aliases
  resolve to their target. Use `list_files` for scan coverage. An absent
  directory may never have been scanned.
- **Choose what to fix first.** Set `rank_by:"severity"` to compare open
  critical counts first, then high, medium, low and informational. Count breaks
  ties. This adds `open_severity` and `open_verdicts` (confirmed, partial and
  pending). The original `severity` also includes fixed and won't-fix reports.
  With `actionable_only:false`, `bug_count` includes every report. Count ranking
  compares open, fixed and won't-fix totals first, then includes duplicates
  and refutations to break ties. These never raise open severity.
- **Read the full ranking.** `top` limits each page to 25 places by default
  and 500 at most. Pass `next_cursor` as `cursor` with the same scope, filters
  and ranking until it is null. Restart without a cursor if the results change.
  Use `max_bytes` to limit the UTF-8 JSON size of the result including the cursor.
- **Follow code that moves.** When a captured range changes, Ledger looks for
  the same text elsewhere in that file. A unique match gives `moved_to`.
  Multiple matches give up to ten `possible_start_lines`. Short fragments can
  yield no suggestion. For `file_missing`, check for a rename. Location
  search does not follow renames. Also try `find_similar_to_draft` with
  `mode:"title"` before filing. After verifying the new path and lines,
  use `append_bug_locations`
  with one location, `replace_primary:true` and the current `expected_revision`.
  Edit history keeps the old primary capture. If the new range was also an
  additional location, its earlier capture stays in `displaced_additional`
  in the old value of the `primary_location` edit.
- **Recover a disconnected checkout.** If the repository moved, use
  `find_ledgers` with `project_key` or `name_fragment` and omit `dir`.
  Check the recorded `repo_path` before creating a ledger. The same name at
  another root can start a separate audit. For an error on `repo_path`,
  restore access to that directory before capturing source or scanning Git.
  To read stored reports meanwhile, use `get_bugs` with
  `check_files:false` and `include_excerpts:false`.
- **Investigate duplicates.** Find overlapping code locations or similar titles
  within or across ledgers, start from one known report, or check a draft title
  and locations before filing. Draft checks include closed ledgers with the same
  original project key by default. They do not include other ledgers linked to a
  project; list those ledgers and search them separately. The results are
  candidates for review, not proof that two reports describe the same defect.
  Reviewed duplicates can point to a canonical report in another ledger while
  retaining both reports and their evidence. Resolving the canonical report
  does not automatically close its duplicates.
- **Organize related work.** Move bugs and tasks between ledgers and add simple
  related-to links. Links follow moves. For a removed item, call
  `list_related_links` with its ID and last owning ledger. Work history
  identifies that owner even if both endpoints are gone. New links require
  live endpoints. One-way bug references can point from an open audit to a closed one
  without changing the archived finding. These are not dependency or scheduling rules.
- **Keep context and larger evidence.** Append ledger notes, use nested task
  lists, and attach text evidence of up to 16 MiB without creating fake tasks
  for each chunk. Find attachment metadata by name, content hash or declared role
  across selected ledgers, including evidence retained after a task was removed.
  Optional language and owner filters narrow the results. Tasks can also carry
  structured data, and a pending task can be edited; its earlier values stay in the history.
- **Queue work for later.** Choose FIFO (oldest first) or LIFO (newest first,
  also called FILO). Entries can hold instructions or links to existing bugs
  and list items, plus optional structured data. Links can cross ledgers.
  Add up to 200 entries in one call. Taking an entry reserves it; finishing it can
  save a result, and does not close or complete its linked record.
- **Track an audit's file coverage.** Use `add_files` for specific files or
  Git-tracked files under a directory or the whole repository. Use
  `assign_files` to name a worker before scanning and `mark_files_done`
  to record completion. Use a queue for exclusive reservations.
- **Maintain projects.** Give projects names, descriptions and appended notes.
  Link a ledger to several projects, and share child projects between parents.
  Cycles are rejected; descendant ledger reads return each ledger once.
- **Report Ledger feedback.** Manually submit a Ledger bug report or feature
  request to a shared inbox, separate from repository audit findings.

Tags are free-form labels, such as `pipeline` or `api`. Case and word separators
are normalized so variants of the same label match. Tag counts cover bugs and
tasks. Assignments and blocker fields help coordination, but do not reserve work
or prevent another agent from changing it.

Task searches cover instructions and task notes. Use tag filters or
`data_filter` for structured values. Other attachment bodies are excluded.

Queues are separate from task lists and their totals. Entries stay visible as
waiting, reserved, parked or finished. Park waiting work with a reason to exclude
it from taking; resume returns it to its original position and retains the last
parking attribution. Both operations require the latest queue revision. Reserved
and finished work cannot be parked. A stopped worker's reservation can be released
explicitly, returning the entry to its original place; reservations do not
expire automatically. Coordinate recovery with the worker, because a queue
cannot stop code edits already in progress. FIFO/LIFO controls which waiting
entry is taken next, not the order workers finish. Unfinished queue entries
also prevent closing their owning ledger.

Use a new request ID for each `enqueue_queue_item` or `take_queue_item`.
Reuse the ID and arguments to recover an uncertain response. A single or
batch enqueue returns the current `queue_revision`, even on a retry. Pass
it as `expected_queue_revision` to park a newly added entry. Only
`claim.state="reserved"` grants work. Even an empty take has a recorded
outcome, so polling again requires a new ID. Use the reservation token to
`finish_queue_item` or `release_queue_item`. Finished entries and reservation
receipts are retained. References follow moved records, and removed list items
remain visible as unavailable.

Retrying a take returns the same claim with its current state. After a
release, another worker can reserve that item, so `item.state` may be
`reserved` while your `claim.state` is `released`. A new take follows queue
order. Check `item.item_id` before applying earlier work to the result.

Queue references and related links skip leading whitespace and show up to
240 UTF-16 code units of the first nonblank line. When `title_truncated` is
true, pass the reference's `record_id` as `item_id` to `get_list_item` for the
full current task. Stored tasks and historical link receipts stay intact.

Recorded queue outcomes can be recovered after ledger closure without changing
the archive. New work still requires an open ledger. Retrying JSON data permits
reordered object keys. Keep array order and values unchanged. For task and
queue data, including batch entries and final results, send exact decimals
as strings if JSON number conversion would round them. Ledger rejects lossy
numeric literals it receives. It cannot detect rounding in the sending client.

Linking a ledger to a project leaves its original `project_key` intact.
With a `project_key`, `project_summary`, `remaining_work`, `hotspots` and
`search_bugs` include only ledgers with that key. Linked ledgers with other
keys are excluded even when the call succeeds. If no ledger has the key,
these tools return `PROJECT_NOT_FOUND`.

For linked ledgers, use `find_projects` to get the `project_id`, then page
through `list_project_ledgers` with that ID. Set `include_descendants:true`
to include child projects. For combined bug counts, pass 1-500 of the
returned IDs to `summarize_ledgers` as `ledger_ids`. Omitting `ledger_ids`
selects every ledger in the database.

For direct links, use `find_projects` with `ledger_id` for projects containing a ledger,
`child_id` for a project's parents, or `parent_id` for its children. All
filters must match. On `PROJECT_KEY_TAKEN`, pass
`existing_project_id` as `project_id` to `get_project`. Project metadata and
membership changes use revision checks.

Project and membership discovery preserve raw legacy keys. `create_ledger`
normalizes the key. Use its returned `project_key` for later reads. If
`project_key_warning` is present, the original spelling selects a separate
project. To include the new ledger there too, use `find_projects` with the
original key, then `link_project_ledger`. Read shared membership with
`list_project_ledgers`. The two keys still select separate sets of ledgers.

Oversized metadata becomes a `kind=truncated` identity stub with `omitted_fields`, plus
the project revision for project records. Use `get_project` or `ledger_summary`
for complete metadata on a known record.

Use `report_mcp_feedback` only when an agent chooses to report a problem or request
with Ledger itself. It requires the caller's actor and model labels and a request
ID; these are declarations, not authenticated identity. The inbox records the
server build and schema, not private database paths or automatic argument dumps.
`list_mcp_feedback` shows metadata and the reply count when present.
Use `query` for the original title or description and `note_query` for
replies. Supply both to require both matches on the same ticket.
`get_mcp_feedback` returns the report, replies and paged status history.
To answer `needs_info`, call `append_mcp_feedback_note` with the
`feedback_id` and your model label. The reply leaves the original report,
status and revision unchanged. Use `triage_mcp_feedback` with the current
revision, actor, model, status and reason. Repeating a status saves nothing.
A feedback item labelled bug is a report, not an independently confirmed defect.

MCP enum inputs accept case, surrounding whitespace and word separator variants,
including feedback kinds/statuses and attachment context/reference kinds.
Results use the advertised canonical enum values; actor and model labels stay literal.

## A typical audit

1. Create a ledger for an audit of a particular repository. A project groups
   related ledgers, including ledgers for different repositories.
2. Have finder agents search existing reports before filing new ones. A report
   normally starts open and pending review; a finder may also record its own
   initial verdict.
3. Have a reviewer confirm, narrow or refute the report. Independent review is a
   choice in your workflow, not something Ledger can establish automatically.
4. Record the resolution: fixed, already fixed, or won't fix. Reopen it if more
   work is needed, and reconcile duplicate reports with the canonical finding.
5. Use summaries and searches to decide what needs attention next. Close a ledger
   when the audit is complete; closing rejects ordinary writes until reopened.

Choose a ledger's bug prefix to identify the audit, such as `REVIEW-OCT25`, rather
than a category such as API or GUI. One ledger can contain all kinds of bugs.
Ledgers created through MCP get an `AUDIT-...` prefix if none is supplied.
New IDs look like `B-REVIEW-OCT25-001`; copy the full returned ID and ledger ID.
Old unprefixed IDs remain supported, but can receive a new local number when
moved. Bug moves preserve evidence and history; they do not move source files,
and the target repository root must enclose the recorded absolute paths.
Moving a bug does not check file existence or recapture evidence.

## Reading reports without misleading counts

A report's **verdict** records the reviewer's judgment. Its **resolution**
records whether it was fixed, declined, or is still unresolved. A duplicate
link identifies which report owns the work. A refuted or duplicate report can
remain unresolved on its own.

For `fixed` or `already_fixed`, `resolve_bug` accepts an optional `commit_hash`.
In a Git repository, supply `HEAD` or an unambiguous hexadecimal commit ID.
Ledger checks it locally and saves the full ID. Outside Git, the default is
to preserve the supplied text. Set `verify_commit` to true to require Git or
false to record an external reference without checking it. The same rules apply
to a new `changes.commit_hash` in `correct_bug`. Put `verify_commit` at the top
level. Ledger only checks a commit when you supply a new reference.

By default, `search_bugs` with `commit_hash` matches only the current reference,
including case. Use the full ID for Git-verified commits and the exact stored
spelling for external or short references. Use `query` for mentions in prose.

To investigate a regression, also set `include_commit_history:true`. Each
`commit_matches` label describes the requested reference alone. `current`
means the bug still names it. `previous` includes fixes cleared by reopening.
`corrected` means a correction replaced or cleared it. Read `get_bugs` with
`include_history:true` to check the reason before treating it as a real fix.
One reference can have several labels on the same bug. Other filters use the
current bug state. Select the compact `commit_hash` field for the current value.

The combined summary's **open** count includes those unresolved refuted and
duplicate reports. Use **actionable open** for remaining bug work: open reports
that are neither refuted nor duplicates. This includes reports still pending
review. Pending tasks are tracked separately. The usual `list_bugs` view defaults
to actionable findings; an explicit complete view can include the others.
Summaries, actionable bug lists and closure check duplicate chains across
ledgers. A cycle or missing target returns `DUPLICATE_GRAPH_INVALID` and
blocks closure.

Both `search_bugs` views return `revision`. Pass it as `expected_revision`
to `set_bug_work` to assign a finding directly from search. If the revision
changed, refresh and reassess before retrying. Notes and attachments do not
advance the revision.

The default summary shows whether a report is actionable and whether
the verifier and reporter labels match. Follow a duplicate's
canonical link for any remaining bug work. Queue entries have their own
work state. `remaining_work` and
`ledger_summary` separately count unfinished queue entries that block sealing.
Use `remaining_work` with `assigned_to:null` to find unassigned bugs and
pending tasks. Omit the filter to see all assignees. Assigning a list
leaves its tasks' assignees unchanged. Both `remaining_work` and
`search_tasks` filter on the task itself. Check `list_lists` for list
owners before taking unassigned tasks. The separate queue count
always covers the whole ledger or project. Tasks sort by ID within each
ledger. Use `list_items` for the order of a plan.

Unassigned bugs can be blocked or already in progress. Each bug in
`remaining_work` has two flags. `has_work_state` means a work label is set.
`has_blocker` means a blocking reason is recorded. If either is true,
use `search_bugs` with `ledger_ids:[ledger_id]`, `bug_id` set to the
record's `record_id` and `fields:["work_state","blocking_reason"]` to
check before taking work. These labels are advisory.

To monitor changes, take a cursor from `summarize_ledgers` and poll
`list_bug_changes`. Its `triage_changes` stream shows duplicate and refutation
edits, and moves between ledgers, alongside the separate filing and resolution
stream. A bug filed as refuted appears there as a refutation. A move is reported
to monitors of both ledgers. Each stream uses its own event IDs. Timestamps
can go backward. When upgrading schema 13, Ledger records the original
filings before adding the resolution history in edit order. Resume with
`next_cursor` even if the most recent timestamp was on an earlier page.

To catch evidence and corrections, use `search_bugs` with `changed_since`.
Changing a duplicate target or directed reference counts on the source bug
only. Adding a related link leaves both bugs out of the feed unless they
change separately. For current relationships, check `list_related_links`
and `list_bug_references` with `direction:"incoming"` on the latter.
Both readers show each available bug's current `resolution`, `verdict`
and `actionable` flag. Follow `canonical_bug_ref` on a duplicate to
check the root separately. Links to live tasks show `task_status`.
Retrying a keyed addition returns the original write receipt.

The ledger and project filters use each bug's current owner, including for
events before a move. An unreadable note or attachment timestamp on a bug
in that scope raises `INVALID_STORED_TIMESTAMP`.
The cutoff is inclusive. Both summary and compact results report
`attachment_added` for uploads to the bug itself. A later commit correction
appears as `resolution_edited` even if the same window includes `resolved`.
This includes adding a missing commit or reason with a later `resolve_bug`.
Older releases did not distinguish that second write from the initial closure,
so older history can still show only `resolved`.

Use `search_bugs` with `evidence_after_resolution:true` to review currently
closed reports with notes or attachments added after or at the same instant
as the last open-to-closed transition. A correction between closed dispositions
does not restart the interval. Reports without a recorded closure are excluded.
In `post_resolution_evidence`, `notes`, `attachments`, `latest_note_at` and
`latest_attachment_at` cover strictly later evidence. The separate `tied_notes`
and `tied_attachments` counts flag unknown ordering. A match with only ties is
ambiguous. Review the evidence before deciding whether to reopen the bug.

Use `ledger_summary` for a ledger's severity totals instead of reading every
report. A reporter-filtered compact search can provide current severity and
status for one agent's findings. Reporter and filing-time fields are optional
compact projections. `search_tasks.completed_since` directly finds tasks that
are currently done and were completed since a time; it needs no full-list scan.

An initial verdict is self-verification. Filing responses expose this explicitly;
the label confirmed does not imply that a second agent reviewed the report.

A closed-since search returns bugs that are closed now and whose latest actual
closure meets the date filter. A bug later reopened is excluded. An activity
report instead counts recorded transitions, so one bug can contribute more than
one closure or reopening. After a move, current totals follow current ownership;
activity remains attributed to the ledger where it happened.

For that current closed cohort, use `search_bugs` with `status:"closed"`,
`resolved_since` set to the cutoff, `view:"compact"` and `fields:["resolution"]`.
The response keeps the qualified bug identity. In `summarize_ledgers`,
`closure_events_by_resolution` counts historical transitions, while
`distinct_currently_closed` counts current bugs by their latest actual closure
and current resolution. Check `counts_complete` and its missing-history and
identity diagnostics before treating the distinct counts as complete.

Large reads have pagination or response budgets, sometimes with a first-record
exception. Agents can fetch a known task, a bounded field, or exact bug references
across ledgers without loading an entire hierarchy.

`read_bug_field` fetches one stored report field or one selected note in bounded,
hash-checked chunks, without checking source files or loading unrelated evidence.
Continue with its returned offset and hash. Note numbers refer to the current
ordered notes, rather than permanent note IDs. The output limit does not remove
the cost of hashing the complete selected value.

`read_bug_fields` selects up to 32 fields from one bug in one stored snapshot,
with up to 16 path segments per selection. Each selection retains its input
position and returns a chunk or a field-local
lookup, changed-hash or offset error. Malformed selections and corrupt storage
fail the call. The total UTF-8 result budget includes identities, hashes and
markers, defaults to 16 KiB and accepts at most 1 MiB. Per-field `max_chars_per_field`
defaults to 4000 here. It and the single-field `max_chars` accept 2 through 40000 UTF-16
code units. `read_list_item_field` and `read_attachment` use that same chunk range.
If a field's non-null `next_offset` equals its `offset`, the budget fitted only
its metadata. Increase `max_bytes` or request fewer selections before continuing;
repeating the same read unchanged cannot make progress.
If one selection still cannot progress or fit at the maximum budget, use
`read_bug_field` for that field instead.
`note_count` is the number of notes on the bug. A note can correct a field
without changing it or the revision, so read the notes when it is above 0.
Typed-field hashes cover the full JSON value. For a bug note, compute SHA-256
over the UTF-8 bytes of `JSON.stringify(text)`, including quotes and escapes.
For an attachment, hash the full raw UTF-8 text instead. Offsets refer to
returned text and never split a surrogate pair.

For small bug reads, use `get_compact_bugs` or `search_bugs` with `view="compact"`.
Passing `fields`, `max_chars_per_field` or `max_bytes` selects compact output
automatically. Explicit `view="summary"` conflicts with any of them. Pass `fields=[]` for identity
and revision alone. Omit `fields` for defaults.
Name report text in `fields` too, such as `fields=["title","failure"]`, to
compare several bugs in one call. Defaults never include it. A text longer
than `max_chars_per_field`, by default 1000 UTF-16 code units, is cut. `cut_fields` on a
record lists every text that was cut, with its full `length`, `next_offset`
and `hash`. Continue with `read_bug_fields`, passing the last two as `offset`
and `expected_hash`. A record without `cut_fields` holds complete text.
These records also carry `note_count`, because a note can correct the text.
Use `read_bug_fields` for nested fields.
Both tools return the selected fields under a strict budget, defaulting to 16 KiB of
serialized result data. That includes continuation and lookup results, but not
the surrounding MCP message. Large records become explicit stubs; full evidence
remains available through the full readers. Exact compact reads retain input
positions and never read current files. Compact file and directory searches
still resolve filesystem aliases, without reading or hashing file contents.
Use an absolute path or file URL for `file` and `dir` across ledgers.
With one entry in `ledger_ids`, you can also use a path relative to that
ledger's repository root. Each ledger checks its own recorded paths before
following a symlink. The `file` filter in `list_bugs` and the `dir` filters
in `hotspots` and `list_files` also accept local `file://` URLs.

Use `actionable_only:true` in searches to exclude refuted and duplicate reports.
Text searches match literal substrings and their Unicode NFC equivalents.
For example, an accented letter matches the same letter typed with a separate
combining accent. This does not strip accents or change stored text.
Whole-word search distinguishes currency from concurrency but does not stem
words or judge meaning.

`search_bugs` returns matches in order of ledger ID and bug number, not by
time. `sort="newest"` puts the latest filed bugs first. `sort="title_first"`
puts bugs with a search term in the title first, latest filed first within each
group, and needs `query` or `queries`. Sorting never drops a match. With a text
search, `title_matches` beside `total` counts the matches with a term in the
title. Repeat the same `sort` when paging. A bug that starts or stops matching
between pages gives `CURSOR_STALE`, as it does without `sort`.
Every page already reads all matches. Sorting also holds one small key per
match in memory.

Location checks compare physical paths. Separate Git worktrees count as
different locations even at the same commit. To compare reports across
worktrees, try `find_cross_ledger_duplicates` with `mode:"title"`.
Its `min_similarity` defaults to 0.6. Set it to 0.5 to match the default
`threshold` of `find_similar_to_bug`. Title comparisons can miss differently
worded reports. A score of 1 can also hide differences. For example,
`Handler 1 drops values` and `Handler 2 drops values` share all the tokens
used for scoring. Tokens shorter than three UTF-16 units are ignored unless
all tokens are short, in which case the whole normalized title is compared.

`find_overlapping_bugs`, `find_similar_titles` and `find_cross_ledger_duplicates`
return each candidate's `revision`. After reviewing the evidence, pass the
source and target revisions to `mark_duplicate` as `expected_revision` and
`expected_target_revision`. Each revision belongs to its row's `ledger_id`
and `bug_id`. If a match points to a different root in `canonical_ref` or
`canonical_bug_ref`, read that root and use its own revision to target it.
Cross-ledger results retain marked duplicates. Skip pairs that already
share a root. If `truncated` is true, pass `next_cursor` as `cursor` with
the same filters for up to 500 more pairs. Marking a duplicate preserves
the cursor. Restart on `CURSOR_STALE` if the comparison inputs change.
Each page compares the complete selection. Narrow `ledger_ids` or use
`find_similar_to_bug` to check a specific report. For same-ledger overlap
clusters, compare `members_total` with the number of bugs listed. Each
cluster lists at most 1,000 bugs.

Before reviewing a bug, request `fields=["evidence_counts"]` in either compact
reader. Save the returned `revision` and `evidence_counts` (notes and attachments)
together. Pass them to `verify_bug` or `resolve_bug` as `expected_revision` and
`expected_evidence_counts`. Notes and attachments do not advance the
revision. The counts guard covers only the addressed report. On
`EVIDENCE_CHANGED`, refresh the compact record and review the new evidence
with `list_bug_notes` and `list_attachments` before deciding again.

Review both reports before setting a duplicate with `mark_duplicate` or
`correct_bug`. The source and target revision checks cannot detect new
notes or attachments. Neither tool accepts evidence counts.

`get_compact_bugs` accepts 1-100 known bug references across one or more ledgers.
Split larger inputs into batches of at most 100; keep each batch's ordered
references and fields unchanged when following its cursor. A larger byte budget
does not increase that input-count limit.

`get_bugs` rejects the batch if any ID has moved or is missing. Use
`get_bugs_across_ledgers` for full records with per-address lookup errors,
even in one ledger. Both full readers omit notes when `include_notes` is
false. For counts alone, pass `fields=["evidence_counts"]` to `get_compact_bugs`.

Both full readers accept `max_bytes` instead of `max_chars`. Try 16384 for
a small client. The strict limit (1 to 1048576) counts the entire successful
UTF-8 JSON result including `omitted` and lookup errors. It excludes MCP
text duplication, transport and whole-call errors. Request the omitted tail
again. If `first_record_omitted` is true, follow `read_hint` for the first
omission before requesting the rest. Try a larger budget, fewer reports,
`get_compact_bugs`, `read_bug_fields` or `list_bug_notes`. If even the
omissions, errors and guidance cannot fit, the call fails with
`BUDGET_TOO_SMALL`. Without `max_bytes` the soft character budget still
allows the first valid report to exceed it.

For stored-only bug reads, use `get_bugs` with both `include_excerpts:false` and
`check_files:false`. `get_bugs_across_ledgers` supports the same flags. Omitting
excerpts alone still permits current-file reads and hashes. Work-list reads
support `include_data:false` to omit their structured data payloads.

To monitor tasks, save the last `event_id` from `list_work_history` as a
string. Pass it back as `after_event_id` to read strictly later events with
the same filters, including completions followed by reopening. If you receive a
`next_cursor`, use it as `cursor` instead of `after_event_id` until the last
page. Keep your saved ID when a poll is empty. Set `include_values:false`
to skip reading and returning the before and after snapshots.

With `item_id`, start from any ledger that held the item. Its history
follows moves, and `list_id` filters that history. With `list_id` alone,
read each ledger separately. On `LIST_LEDGER_MISMATCH`, start over with
`current_ledger_id` as `ledger_id` and the same list ID.

`create_list` trims root list names and compares them case-sensitively
within a ledger. On `LIST_NAME_TAKEN`, pass `existing_list_id` as `list_id`
to `list_items`. Check the creator and contents before reusing the list.
Another worker may have created it. If the error omits the ID, use
`list_lists` and look for a matching root with `parent_item_id:null`.

When `get_list_tree` is truncated, `truncated_at` identifies the first
omission. Reading only that list can miss other branches. For a complete
read, start over from the selected `root_list_id` or page `list_lists`
for all roots (`parent_item_id:null`). Page `list_items` with `status:"all"`
for each root and repeat for every `child_list_id`. Task status filters
hide the entries that point to child lists.

`list_lists` and `search_tasks` order creation times by instant, then ID.
Moving a nested list to a different parent advances its revision and those
of its descendants. Refresh observations before assigning or removing them.
If an edit or removal would lose invalid text bytes or repeated JSON keys,
Ledger refuses it. Removal also fails if a stored column outside the work
snapshot has a non-null value. Inspect the reported field before retrying.

Both `list_items` and `search_tasks` accept `include_resolution:false` to omit
completion bodies independently of `include_data`. To guard a batch update,
request `include_list_revision:true` in `search_tasks`. Copy each task's
`item_id`, `list_id` and `list_revision` together into `expected_items` for
assignment, completion or reopening. Truncated records include these keys
too. Read any omitted fields needed for the decision before acting.

For `mark_list_items_done`, include `note_count` and `attachment_count` in
each expectation to guard a review against new evidence. Copy the counts
from the first `get_list_item` page, using zero for absent counts. Attachments
include notes. A mismatch on a pending task cancels the batch with
`EVIDENCE_CHANGED`. Review the evidence before retrying.

`mark_list_items_done` preserves earlier completions. If a supplied resolution
was skipped, `resolution_skipped_indices` lists every affected position in
`item_ids`, starting at zero. Counts use distinct tasks. An earlier call may
already have saved the resolution. Check `get_list_item` before adding new
findings with `append_task_note`.

For `remove_list_item`, pass `expected_owner` with the `item.list_id` and
`list_revision` from one `get_list_item` read. To detect new evidence, include
`note_count` and `attachment_count` in the same object. Copy both from
`item`, using zero for an absent count. Adding evidence leaves the list
revision unchanged. A count mismatch returns `EVIDENCE_CHANGED` and leaves
the item in place.

`remaining_work` and `list_items` return full text by default. Set `max_bytes`
(1 to 1048576) for previews up to 240 UTF-16 units. Task previews skip leading
whitespace and stop at the first line break. The budget covers the entire
successful result data, including the cursor, in UTF-8.
Look for `title_truncated` or `content_truncated`. Fetch the full task with
`get_list_item` or read long text in chunks with `read_list_item_field`. In this mode `list_items` omits data and resolutions unless
you set `include_data` or `include_resolution` to true. Keep preview mode
when paging. Increase the budget on `BUDGET_TOO_SMALL`.

To find a specific task metadata value, pass `data_filter` to `search_tasks`.
For example, `{"path":["priority"],"equals":"P1"}` tests the top-level priority
inside `data`. Use literal keys and zero-based array indices as strings, such
as `["checks","0","passed"]`. Strings match exactly, including case. Numbers,
booleans and strings stay distinct. Null matches an explicit null alone.
Missing paths never match. Filtering works even when `include_data` is false.

The optional `max_bytes` limit on `search_tasks` bounds the complete
successful result data, including totals and the continuation cursor, from 1 to
1048576 UTF-8 bytes. A task that cannot fit on its own gets an identity stub
with `truncated:true`. Spare space goes first to matching note IDs, then to
pairs of evidence counts. Missing counts on stubs are unknown. Use
`get_list_item` for counts or `read_list_item_field` for chunks of task
content or resolution. Continue with `next_cursor`. A budget too small for
identity and continuation returns `BUDGET_TOO_SMALL`. The surrounding MCP
message is excluded from this limit.

### Assign pending scans

Use `list_files` with `assigned_to:null` to find unassigned pending files.
Omit the filter to see all pending files. Pass `ledger_id`, `paths`,
`actor_id` and the new worker's `assigned_to` label to `assign_files`.
Set `assigned_to:null` to clear a label. Assignments are advisory.

To avoid overwriting another worker, pass `expected_assigned_to:null` for
unassigned files or the exact previous label for a handoff. A mismatch on
any pending file returns `ASSIGNMENT_CONFLICT` and cancels the batch.
Omitting the guard allows reassignment. Ledger counts changed, unchanged
and already completed files separately and lists unknown paths in
`not_tracked`. Reuse the same `request_id` and arguments for an uncertain
write. Completion preserves the label unless you supply `assigned_to`.

Retries of `assign_files`, `mark_files_done` and `reset_files` with the
same key and arguments return the original result. A saved `remaining:0`
can predate a reset. Use `list_files` with `status:"all"` for current
assignments and coverage.

To guard completion, use `list_files` with `check_files:true` before reviewing
the files. Save each `path` and `current_file_sha256`. Pass `mark_files_done`
the reviewed worker in `expected_assigned_to` (null for unassigned) and an
`expected_hashes` array with one `{path,sha256}` per distinct path. This
enables hash capture. A changed assignment, changed file or unreadable
pending file cancels the batch. File reads precede the write transaction.
Ledger cannot prevent edits after the hash is read.

### Checking file coverage after edits

Set `capture_hashes:true` on `mark_files_done` to save a SHA-256 fingerprint
of each newly completed file. Ledger reads the bytes at completion time, which
can differ from what the worker saw earlier. If a pending file cannot be read
or exceeds 16 MiB, the whole batch fails. Leave oversized files pending
when hashes are required. Exclude those paths from both `paths` and
`expected_hashes` to finish the rest. Already completed files retain their
original attribution and baseline, even if you supply a different hash.
Use `reset_files` before recording a new scan. A retry with the same
`request_id` and arguments returns the saved result without reading the
files again.

Scan counts cover the paths already added to the ledger. Zero remaining
can miss new files. After Git additions or renames, repeat `add_files` with
`all_tracked:true` and the same directory scope. Directory aliases must
resolve inside the repository. Check `rejected` and
`rejected_total`. New paths start pending. Old paths keep their history
even if they no longer exist.

For `list_files`, a tracked directory keeps its original paths if replaced
by a symlink. To inspect the target, pass the target directory directly.
Use filesystem paths for scan writes. Changes to matching paths, assignments
or completion metadata can invalidate a cursor. Restart without a cursor on
`CURSOR_STALE`. During active scans, filter by `dir` or `assigned_to` to
reduce restarts. The `counts` summary still covers the whole ledger.

For active workers, set `live:true` on every page of `list_files`,
`list_queue_items`, `remaining_work` or `search_tasks`. Each page continues
after the last path, queue sequence, work key or task creation time and ID,
even if that entry stopped matching. Totals reflect the current selection.
New entries behind the cursor can be missed. A moved record can appear
twice. Keep the filters unchanged. For a final audit, restart without
`live` or a cursor and handle any stale pages.

If a path disappears before review, leave it pending. Use `append_ledger_note`
to record the rename or deletion before closing the ledger. Pending paths
count toward `remaining` but allow closure. Without hash checks,
`mark_files_done` accepts a missing path for work reviewed before it disappeared.

Page through `list_files` with `status:"done"` and `check_files:true`.
Compare `scanned_file_sha256` with `current_file_sha256`, or use `file_changed`.
True means the bytes differ. Null means the original or current hash is
unavailable. Each page checks the current files independently. Neither checking
nor re-adding a tracked path resets coverage. Both options default to false.
The first fingerprinted completion or reset of a completed file can create
the optional scan history table. A reset records the prior completion even
without a hash. Ledger never infers an earlier hash from the current file.

To schedule a rescan, call `reset_files` on the completed paths. It clears
their completion and assignee. To guard against a later completion, copy
`path`, `done_at`, `done_by` and any `completion_id` from `list_files` for each
distinct path into `expected_completions`. If the same actor completed the
path twice in one millisecond, the current ID is required for a guarded reset.
A missing, pending, changed or ambiguous completion cancels the batch. Use fresh
request IDs for the reset and new scan. Pending files do not block
`close_ledger`. Unfinished queue entries, including parked ones, do.

A correction can restore an actionable bug in a closed ledger. Check
`ledger_summary` or `remaining_work` even if the ledger is closed. A fresh
`close_ledger` call flags those bugs and leaves the ledger closed. Use
`reopen_ledger` before resuming ordinary writes.

### Find prior decisions before assigning work

Use `search_prior_work` to check a proposed change across bugs and tasks.
Pass `project_key` to search every audit with that key, open or closed, or
select up to 500 exact `ledger_ids`. Ledgers linked to a project only through
its `project_id` have another key: get their IDs from `list_project_ledgers`.
With `project_key`, the answer gives `ledger_count` instead of repeating every
ID. A `seed` identifies
one bug or task leaf by `ledger_id`, `kind` (`bug` or `item`) and
`record_id`. With no explicit selection it searches only the seed ledger.
It excludes the seed from results and checks direct links and explicit ID
mentions. Links to other audits never widen the selection.
For a bug, direct links include reports marked directly against it.
`seed_links` previews up to eight links. Check `omitted_seed_links` and page
through `results` for other matches in the selected ledgers.

To include indirect duplicates, page `search_bugs` with
`fields=["duplicate_of","evidence_counts"]`. Compare both `ledger_id` and
`bug_id` in `duplicate_of` with the current canonical address. Review notes and
attachments on each matching report separately.

To guard the entire group, select `duplicate_evidence` in a compact read
before review. It includes the canonical address and totals for reports,
notes and attachments across all ledgers, even when reading a single bug.
Save `duplicate_evidence.token` and pass it as `expected_duplicate_evidence_token`
to `verify_bug` or `resolve_bug` with the addressed report's revision. This
optional check traverses the group again in the write transaction. A change
to membership, direct links, revisions, addresses or evidence counts returns
`EVIDENCE_CHANGED`. Review again before retrying. A successful verdict
changes the revision, so refresh before resolution.

For a proposed retry, pass `questions` such as
`["receipt",{"alternatives":["retry","replay"]}]`. Each concept gets a
separate question. Any term can match. Supply up to 50 literal alternatives
in total, each a single paragraph of up to 275 UTF-16 units. Matching
ignores case and uses substrings unless `whole_word` is true. A `draft`
without questions is one literal phrase. With questions, only those terms
and explicit IDs in the draft guide the search. Use either draft or seed.
Add `paths` for exact case-sensitive filenames or paths, `tags` for
normalized labels, or `references` for known qualified records and their
mentions. Each adds leads independently. Use the recorded path or a
filename because this search does not resolve symlinks. A shared filename does not
establish an edit conflict. A bare legacy bug number in prose is ambiguous.

The search covers task instructions, current resolutions, bug prose,
judgments and notes on both bugs and tasks across all states. It includes
refuted findings and duplicates. Check the canonical pointer and the
report's own evidence. Set `search_task_notes:false` to skip only task notes.

For tasks alone, `search_tasks` matches instructions or note text with
`query`. Set `search_notes:false` for instructions alone. Each task appears once.
When only notes match, `matching_note_id` identifies the newest matching note
if space permits. Search does not verify the note's stored length or hash.
Pass the ID as `attachment_id` to `read_attachment` to verify and read it.

To search nested task data, repeat `search_prior_work` without a cursor
and set `data_mode` to `values`. This checks nested strings even on tasks
that were missing from the first search. Data matches come first.
Keys alone do not match. Use
`list_work_history` for earlier decisions cleared by reopening and
`read_attachment` for cited evidence. History, live source files and
attachment bodies other than task notes are outside this search.

Direct addresses, seed relationships, ID mentions and file clues precede
ordinary text. Ranking favors distinct questions together in one paragraph
within 275 units, then across a record, then distinct terms. Equivalent
spellings of the same literal earn one vote. Offsets use the original text.
If a match spans more than 275 stored UTF-16 units, follow the excerpt's
reader from its offset to see the full match. Term indexes start at zero. `total` counts
unique records, and `visible` counts records showing the match in this
page's excerpts. Check unmatched questions and matches without visible
evidence separately. Try other terms or widen the selected ledgers when
needed. Neither a hit nor an empty result decides whether two changes
can proceed independently.

Inspect the resolution alongside the proposal. For bugs and tasks with
notes, `notes.match_id` identifies the strongest matching note and
`notes.latest_id` identifies the newest. An omitted note can qualify
both. Use `list_bug_notes` or `get_list_item` to check the rest. Open each
excerpt with its `reader`. Use `record_id` as `item_id` for task fields,
or as `bug_id` with `ledger_id` for bug fields. Pass the exact `field_path`.
For a bug note pass `note_id` to `read_bug_note`. For a task note pass
`note_id` as `attachment_id` to `read_attachment`. Supply the excerpt's
`expected_hash` and `offset` to read the match directly. For full context,
start at zero and follow `next_offset` until null. Recheck ownership
before relying on a result.

`omitted_matching_fields` counts matches without an excerpt showing the
match. If space permits, `other_matches` points to up to four of them.
Use each pointer's reader, address, offset and hash just as for an excerpt.

Pages default to 20 records (maximum 100) and 16 KiB (maximum 1 MiB)
of UTF-8 result data including the cursor. Increase `max_bytes` on
`BUDGET_TOO_SMALL`. A truncated record keeps its address. Follow
`next_cursor` unchanged until null, changing only `limit` or `max_bytes`.
A null cursor ends record paging even if evidence is incomplete. Restart
without a cursor on `CURSOR_STALE` or `CURSOR_MISMATCH`. Each page reads
a fresh snapshot and checks the ordered results and evidence for changes.

### Inspect stored bug locations

Ordinary bug locations retain the file's report-time SHA-256 checksum. Reads
compare the whole file and captured range separately. For a sanitized report,
set `metadata_only:true` on the line-range location. Ledger records the path
and unverified coordinates without opening the source, hashing it or storing an
excerpt. Use `search_bugs` with `bug_id` to find exact current addresses across
ledgers, including every match for a repeated legacy ID.

Source capture decodes text as UTF-8. Invalid bytes can appear as replacement
characters in excerpts. If a checked file contains invalid UTF-8 anywhere,
full bug reads report `current_file_non_utf8:true` and `drift:unavailable`.
Use `file_changed` to compare the complete raw files. A changed file cannot
establish the encoding of the original. Unchecked and metadata-only locations
omit the flag.

`list_bug_notes` returns up to 20 notes by default, newest first, within
the 16 KiB default response budget. Use `limit:1` for only the latest
note or `include_text:false`
for an index of IDs, authors, times and sizes. Use `read_bug_note` with the
returned ID for bounded text, or use `["notes","0","text"]` to select the first
note by its current position. New `append_bug_note` calls return a stable ID
that follows the bug on a move, with the `length` and `hash` of the stored text.
Compare them instead of reading the note back. `hash` is the one `read_bug_note`
returns: SHA-256 of `JSON.stringify(text)`. An old retry can still return its
original response without those fields.

For the latest ledger handoff, call `list_ledger_notes` with `order:"newest"`
and `limit:1`. Use `include_text:false` for IDs, authors and timestamps only.
Use `query` to find a case-insensitive literal substring in ledger note text,
including when text is omitted from the result. The default is oldest first
with text. Ledger breaks timestamp ties by append order. Keep the order and
query unchanged when paging.

By default, a matching append invalidates a note cursor. For a busy feed,
use `snapshot:true` on every page of `list_bug_notes`, `list_ledger_notes` or
`list_project_notes`. The original matches and `total` stay fixed. Each page
reports `new_notes`, the count of matching appends since the first read,
even if a writer's clock went backwards. Restart without a cursor to include
them. Keep the same filters, order and mode. Use stable IDs to revisit notes.
Restart on `CURSOR_STALE` if the original membership or ordering changed.

### Add context without changing completed work

| Record | Add a note | Read notes | Find by note text |
| --- | --- | --- | --- |
| Bug | `append_bug_note` | `list_bug_notes` | `search_bugs` or `search_prior_work` |
| Task | `append_task_note` | `get_list_item` | `search_tasks` or `search_prior_work` |
| Queue entry | `append_queue_item_note` | `get_queue_item` | `find_queue_items` with `note_query` |
| Ledger | `append_ledger_note` | `list_ledger_notes` | `list_ledger_notes` with `query` |
| Project | `append_project_note` | `list_project_notes` | `list_project_notes` with `query` |
| Feedback ticket | `append_mcp_feedback_note` | `get_mcp_feedback` | `list_mcp_feedback` with `note_query` |

New bug, task, queue and ledger notes require an open owning ledger.
Project notes advance the project revision. Use an optional `request_id` of up
to 128 UTF-16 units, unique per project. The first keyed write creates the
optional `ledger_project_note_receipts` table. Identical retries return the
original note and revision. Changing the text or attribution under the same
key returns `REQUEST_ID_CONFLICT`. Without a key, repeating a write appends
another note. The `query` filter matches a literal substring, ignoring case.
`list_project_notes` defaults to oldest first with text. Set `order` to
`newest` and `limit` to 1 for the latest note. Use `include_text:false` for
metadata only. Keep the same order and query when paging.

To read one indexed note, call `list_project_notes` with `project_id` and
`note_id`, or `list_ledger_notes` with `ledger_id` and `note_id`. Omit
`cursor` and `include_text`. The note must belong to that owner and match
any supplied `query`. A missing match returns an empty page.

Use `append_task_note` with `ledger_id` and `item_id` for a pending or
completed task. Notes follow the task across moves. They leave the list
revision, completion and work history intact. Full task reads and untruncated results
show `attachment_count` when positive and `note_count` for the subset with
`metadata.role` equal to `note`. This includes existing attachments with that
role. Use `list_attachments` for other evidence. For a long existing note,
continue with `read_attachment` using `note_id` as `attachment_id` and
`next_offset` as `offset`.

If `list_attachments` returns `ITEM_MOVED`, repeat the read with
`current_ledger_id` as `ledger_id`, the same `item_id` and no cursor.
If the address has no attachments and the item has no current owner or
history, you get `ITEM_NOT_FOUND`. Check the ID with `list_items` or `search_tasks`.
If a task note or attachment write returns `ATTACHMENT_OWNER_MISMATCH`,
check `current_ledger_id` and `current_list_id` against `get_list_item`
before writing. Changing the ledger starts a new request.
Keep the original ledger ID when retrying a keyed write.

`search_tasks` and `search_prior_work` skip removed tasks and their notes.
If `ITEM_NOT_FOUND` or an empty `list_attachments` result includes
`removed:true`, use `last_ledger_id` as `ledger_id` with the same `item_id`
in `list_attachments` or `list_work_history`. Start without a cursor. Check
the removal event before assuming who removed the task.
Otherwise, page through `list_work_history` with `item_id` and any
`ledger_id` that held the task. Call `list_attachments` with the same
`item_id` and the `ledger_id` from the `removed` event. For entries with
`metadata.role` equal to `note`, pass `attachment_id` to `read_attachment`.
The index uses attachment ID order. Compare `created_at` across pages to
reconstruct the timeline. Equal timestamps do not establish write order.

For task notes, `get_list_item`, `search_tasks` and `search_prior_work`
compare timestamps by instant across time zones. Ties use note ID as a
stable ordering key. Unknown times sort as oldest. If a review spans an
upgrade, restart from the newest page to pick up the corrected order.

Use `append_queue_item_note` with `queue_id` and the queue entry's own
`item_id` to add a correction in any state. It preserves the original result,
reservation and linked work. A new note advances the queue revision. Refresh
stale queue pages.

All three note tools for tasks, queue entries and feedback require
`actor_id`, `text` (up to 4096 UTF-16 units) and a unique `request_id`
(up to 128 units). Use the same arguments to recover a lost reply. Task
keys are scoped to the original ledger, queue keys to the entry and feedback
keys to the ticket. Different text or attribution under the same key in that
scope returns `REQUEST_ID_CONFLICT`.

`get_list_item`, `get_queue_item` and `get_mcp_feedback` include up to ten
recent notes, newest first. For older notes repeat the original call with
`next_before_note_id` as `before_note_id`. Stop when the continuation is null
or absent. Feedback status history pages independently.

To detect new evidence during review, save the counts from the first detail
page. Tasks and queue entries return counts under `item`. Feedback returns
`note_count` at the top level. Use zero for missing counts on these reads.
On each older page pass the original `note_count` as `expected_note_count`.
For tasks also pass the original `attachment_count` as `expected_attachment_count`.
On `EVIDENCE_CHANGED`, restart at the newest page without the old counts or
`before_note_id`. Without the guards, a new note can fall outside the older
pages even though their counts include it.

On queue entries and feedback tickets, `note_query` matches a literal
substring in any note, ignoring case. Use up to 256 UTF-16 units.
All supplied filters must match. Each record appears once with the newest
`matching_note_id`. Pass that ID as `note_id` to `read_follow_up_note` with
the queue entry's `queue_id` and `item_id`, or the ticket's `feedback_id`.
Increase `max_bytes` if a truncated ticket omits the match ID.

Use `noted_since` on `find_queue_items`, `list_mcp_feedback` or `search_tasks`
to catch up on notes. Supply an inclusive ISO timestamp with seconds and a
timezone. Any `note_query` (or task `query`) must match a note at or after
that time. For tasks this requires notes and conflicts with `search_notes:false`.

Pass the first page's `note_count` as `expected_note_count` to
`finish_queue_item` or `triage_mcp_feedback`. On `EVIDENCE_CHANGED`, restart
the review before deciding again. The queue reservation remains active.
Ticket triage still requires `expected_revision`.

To read one entry without paging, call `get_queue_item` with `queue_id` and
either the queue entry's `item_id` or its original one-based enqueue `sequence`.
A linked record has its own separate `record_id`. The reply includes any
recorded result. Set `include_data` to true for the original data. Both
`get_queue_item` and `list_queue_items` accept `include_bug_resolution:true`
to show a linked bug's resolution, verdict, actionable status and any
canonical duplicate reference. `find_queue_items` includes these by default.
All three reads show `reference.task_status` for a live task. Legacy tasks
with no status count as pending. Removed items have `available:false`.
Neither removed items nor nested lists have a task status. Completing
a task leaves its queue entry unchanged.

Use `list_id` in `search_tasks` for direct tasks in one list, excluding nested
lists. Use `project_key` for every ledger of one project. Use `queue_id` in
`find_queue_items` for one queue. These filters apply alongside `ledger_ids`. Keep the same filters on subsequent pages.

Starting with a bug or task, use `find_queue_items` with a `reference` containing
`kind` (`bug` or `item`), current `ledger_id` and `record_id`. Omit `ledger_ids`
to find entries in queues owned elsewhere. Supplying it restricts queue owners.
For a removed task, copy only `kind`, `ledger_id` and `record_id` from the
retained reference. The ledger is the task's last known owner, falling back
to the saved address if work history is missing. Matches show
`available:false`. New queue entries still require a live target.
Use `reserved_by` for an exact active worker label or `state` for a queue state.
`unfinished_with_resolved_bug:true` checks the directly linked report. An open
duplicate stays out of those results even when its canonical bug is fixed.
To review duplicates, omit that filter and pass the returned
`reference.canonical_bug_ref` values to `get_compact_bugs` in `references`
with `fields=["resolution","actionable"]`. Nothing is finished automatically.
Use the returned `queue_id` and `item_id` with `get_queue_item` for details.
Results follow queue owner, queue ID and enqueue sequence. Restart without a
cursor on `CURSOR_STALE`.

### Find supporting evidence

Use `search_attachments` with `ledger_ids` and `browse:true` to page through
metadata across owners, including removed tasks. To narrow the results, use
`created_since` (inclusive, with timezone), `created_by` (exact actor ID),
`query` (name), `hash` or `role`. Any of these filters works without `browse`.
Language and owner can narrow the results further. Use `read_attachment` for
the body.

Attachment reads verify the body against its recorded hash and lengths when
loading it. Unchanged continuation reads may reuse a validated body cache;
they do not promise a fresh full-content hash for every chunk. Optional producer
metadata records roles, language, qualified inputs and declared compatibility.
Role, language and compatibility labels each allow at most 128 UTF-16 code units;
longer compatibility explanations belong in attachment content.
These declarations do not verify compatibility or authorize execution.
`add_attachment.expected_context` checks that the qualified destination matches
the caller's intended ledger, bug or item.

### Resolve or correct a bug

`verify_bug` takes `rationale` and `counter_evidence` for a pending bug.
Reads and corrections call that rationale `verdict_rationale`.

`resolve_bug` also judges a pending bug when it receives `verdict` (`confirmed`
or `partial`), `verdict_rationale` and `counter_evidence` together. It records
the verdict and then the closure as two history entries under one revision
increment. A bug that already has a verdict refuses these fields. Refuted
reports are not closed; record that verdict with `verify_bug`.

`resolve_bug` can include a `work_patch` to set or clear `assigned_to`,
`work_state` and `blocking_reason` in the same revision as the closure. Use
`correct_bug` for audited exceptional corrections. Setting its verdict to
confirmed, partial or refuted requires both `verdict_rationale` and
`counter_evidence` in the same changes object. Changing either reasoning field
also requires supplying the verdict. Resetting to pending rejects
those companions and clears the prior reasoning. The returned `changed` names
logical groups. A change to the reasoning alone can report `["verdict"]`.

For exact arguments, limits and recovery instructions, have the connected LLM
call `how_to_use_this_mcp` and consult the tool descriptions from that server.

## One database, possibly several server processes

The database is the SQLite file holding your bugs, tasks and evidence. Configure
every LLM app to use the same explicit, absolute `LEDGER_DB` path. Two files with
the same name in different directories are separate databases.

An app launches Ledger as a local process and controls its lifetime and reuse.
Different apps or sessions may run separate processes. They share records through
the database file. This version uses a local connection, not an HTTP service.

When an app connects, `server_info` reports the actual database path, database
schema version and compiled build. Check these before allowing it to write.
The installer checks supported global settings, but app or project overrides
can select different settings.

Without an explicit path, Ledger uses a versioned file under `~/.ledger`.
Another versioned default requires explicit selection. If the default is
missing or empty, setup and direct startup check the same directory for
other `.db`, `.sqlite` and `.sqlite3` files and their SQLite sidecars.
If any are present, choose the verified database with `--database` during
setup or set `LEDGER_DB` before starting the server.
Keep databases outside every release's `dist/`. A build stops before swapping
output if it finds a SQLite database there, including in a subdirectory.
Package managers can remove `node_modules` during installation, update or
uninstall. Ledger refuses to create a database there. For an existing one,
stop writers and verify a backup outside the installation before changing
packages. Keep the original until every client confirms the recovered path.
Ledger reserves `~/.ledger/` and `~/.ledger/backups/` as directories. You can
open a backup file inside the latter. New databases cannot occupy the
`logs/` or `inode-guards/` trees under `.ledger/`. These restrictions include
case variants and empty files. The identity guard uses the OS account home
even when `HOME` differs. Existing databases remain accessible for recovery.

Startup leaves existing records and the schema version intact. It can add
indexes for global and list-scoped task reads, queue references and incoming
duplicates. These use extra space and add work to writes. A missing optional
index is retried on a later open. Earlier schema-20 builds can use the file.

## Connect an LLM app

Ledger requires Node.js 22.14 or newer (23.6 or newer on the 23 line) and a local filesystem on macOS or Linux.
Source capture also requires macOS kernel support for `O_RESOLVE_BENEATH` and
`O_NOFOLLOW_ANY`, or Linux 5.6 or newer with `openat2` permitted by its sandbox.
Other operating systems and kernels lacking these facilities are unsupported;
capture refuses to fall back to pathname checks. The SQLite module
bundled by `better-sqlite3` needs glibc 2.34 on Linux (Debian 12, Ubuntu 22.04,
RHEL 9), or musl as on Alpine Linux. For glibc 2.28 to 2.33 (Debian 11, Ubuntu
20.04, RHEL 8) the package ships the same version in
`prebuilds/linux-<arch>/better_sqlite3.node`, compiled from that package's
unmodified source in Red Hat's UBI 8 image, and uses it only there.

For a first install, close the client and run `npm install -g bug-ledger-mcp`.
On Alpine, run `bug-ledger-mcp build-native` before setup. Then run
`bug-ledger-mcp setup claude`. Substitute `codex`, `antigravity`
or `opencode` as needed. Codex needs its CLI on PATH. For an existing
installation, use [Updates and backups](#updates-and-backups) before
replacing any files.

The npm package includes dependencies, native helpers under
`prebuilds/<platform>-<arch>/` for macOS and glibc Linux on arm64 and x64,
and checksums in `prebuilds/SHA256SUMS`. These paths are relative to the
installed package. A source checkout builds its own helpers.

`bug-ledger-mcp build-native` compiles the included C source into `dist/`.
It requires the headers for your Node.js installation, a C compiler and
system headers. Use `xcode-select --install` on macOS, `build-essential` on
Debian or Ubuntu, or `apk add build-base linux-headers` on Alpine. If
`node_api.h` is missing, install matching Node development headers or set
`NODE_INCLUDE_DIR` to the directory containing it. Local builds take
precedence over the bundled helpers, even if a local helper fails to load.
Reinstalling or replacing the package can discard local builds. If you
depend on them, run `build-native` again with that installation's CLI.
If setup fails after a database file appears, keep it and its SQLite
sidecars. Check the path, repair the helper if indicated and retry setup
with the same database.

Setup stops if either helper is missing. It reuses the database and
requires the same server path as other registered clients. On first setup it uses
`--database`, then `LEDGER_DB`, then the versioned default under `~/.ledger`.
Setup resolves relative paths from the working directory, following existing
symlinks before `..`. Supply a filename without a trailing slash. In a shell,
use `"$HOME/work.db"` if you need quotes around a path in your home directory.
Setup saves an absolute path. An explicit selection must match the database
already shared by registered clients.

Before removing the last registration, save the `database` path from
`doctor`. For a custom database, pass that verified path with `--database`
on the first setup after reinstalling. Otherwise setup can open or create
the default database and leave your earlier work out of view.

Before creating a database, setup checks the settings location and stages
the proposed JSON or JSONC edit in memory. Give OpenCode an object such as
`{}` if its settings file is empty or contains only comments. Setup rejects
duplicate Ledger enablement keys and checks that saved Node commands are
executable. If other database files make the default
ambiguous, select the verified current file explicitly.

Set `LEDGER_REQUIRE_EXISTING_DB=1` to require an existing Ledger database.
Use `0` or leave it unset to allow creation when the path is safe. Setup and
direct startup reject all other values, including `true` and an empty string,
before opening a database. Setup saves `1` in the client settings to prevent
later launches from replacing a missing database. Repeating setup from the
same release repairs a missing guard.

Setup refuses to run from an `npx` cache because npm may delete
that copy. Before writing a new registration, setup starts the selected
server on the chosen database and checks its build, schema and database path.
Restart the client and compare its `server_info` with `bug-ledger-mcp doctor`.

### Other MCP clients

`setup` edits the settings of Claude Code, Codex, Antigravity and
OpenCode. For any other local client that can start a stdio server, add the
entry yourself. These commands print the two paths:

```sh
node -p process.execPath
echo "$(npm root -g)/bug-ledger-mcp/dist/index.js"
```

```json
{
  "mcpServers": {
    "ledger": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/bug-ledger-mcp/dist/index.js"],
      "env": {
        "LEDGER_DB": "/absolute/path/to/ledger.db",
        "LEDGER_REQUIRE_EXISTING_DB": "1"
      }
    }
  }
}
```

The settings file and the outer key differ between clients. Check the
client's own documentation.

To share findings with your other clients, use the `database` path from
`doctor`. For a first install without a supported client, choose a new file
in an existing directory outside the installation. Leave out
`LEDGER_REQUIRE_EXISTING_DB` for the first start, which creates the database.
Then add it, so that a missing file is reported instead of replaced by an
empty one. Restart the client and check the path in `server_info`.

`doctor`, `upgrade`, `rollback` and `repair-node` do not see an entry that you
added by hand. After changing the release or the Node version, correct its
paths yourself. `backup` needs at least one client registered by `setup`.

### Global settings

| Client | Where setup reads or writes |
| --- | --- |
| Claude Code | `~/.claude.json`, or `.claude.json` under `CLAUDE_CONFIG_DIR`. An existing `.config.json` in `~/.claude` or the selected config directory takes precedence. |
| Codex | `config.toml` under `CODEX_HOME` or `~/.codex`. Codex setup creates the directory if missing and uses the Codex CLI. |
| Antigravity | `~/.gemini/config/mcp_config.json` or `LEDGER_AGY_CONFIG` |
| OpenCode | `opencode/opencode.json` or `opencode/opencode.jsonc` under `XDG_CONFIG_HOME` or `~/.config`. If both exist, set `LEDGER_OPENCODE_CONFIG` to the file the client uses. |

New JSON and JSONC lines follow the file's first line ending. Codex writes
its own registration and may normalize TOML line endings to LF.

Use absolute paths for overrides. Empty client directory variables use
the defaults. Unset `LEDGER_AGY_CONFIG` and `LEDGER_OPENCODE_CONFIG` to
use the default files. Empty filenames are invalid.

Run setup, doctor, backup and release switches with the same profile
settings as your clients. Maintenance only sees the active profiles.
If there is no active registration and you omit the database path, setup
checks known inactive default settings for all five clients. If a previous
registration exists or the settings cannot be verified,
check the previous `LEDGER_DB` and rerun setup with `--database /absolute/path.db`.
Checking an inactive Codex profile requires the Codex CLI on `PATH` unless
you supply the database explicitly. Setup leaves inactive files unchanged.
It cannot discover arbitrary old profile directories. Supply their database
explicitly.

Check the client's own status in the project where you intend to use Ledger.
Some clients disable MCP in untrusted folders.

### Install from source

```sh
git clone https://github.com/Alex-R-A/bug-ledger-mcp.git
cd bug-ledger-mcp
npm ci
```

If Ledger already works in another supported app, add a missing registration
from this checkout.

```sh
npm run mcp:install -- claude
```

Substitute the app name. The installer reuses the existing server and database
paths when the saved global registrations agree. It leaves an existing Ledger
entry unchanged and refuses conflicting or unverifiable settings. It does not
build code, create a database, deploy an update or restart an app.

For a first installation, build a copy that no running client uses.

The build needs a C compiler, platform development headers and this Node
distribution's `include/node` headers. On macOS, its SDK must expose the required
open flags. Set `NODE_INCLUDE_DIR` if the Node headers are stored elsewhere;
`CC` may select the compiler executable. No headers or dependencies are downloaded
by the native build. `npm run build` compiles the native helper and TypeScript
from a private source snapshot before replacing `dist`. Keep the resulting
`dist/native-capture.node` and `dist/db-file-helper` beside the compiled JavaScript,
and build separately for each operating system and architecture. A helper in
`dist/` takes precedence over `prebuilds/`. Runtime never builds a missing helper.
The native implementation and the full test suite run on macOS (arm64) and on
Linux arm64 (Debian 12, gcc 12, in Docker). The macOS x64 prebuilt helpers have
been run under Rosetta. On Linux x64, under QEMU 10.2 user-mode emulation in
Docker (older QEMU lacks `openat2`), the prebuilt helpers capture source and
refuse `../` and symlink escapes, and the capture and database-guard tests
pass. The full suite has not passed there: emulation is slow enough that tests
with process or build time limits time out. No native x64 Linux machine has
been used.

Build a separate checkout from the one used by running clients. Replacing the
output directory briefly makes it unavailable. If a build is interrupted during
that replacement, inspect `.ledger-build` for a `previous-dist` directory before
removing its `lock` directory or restarting the build. Preserve any recovered
output before cleanup. A failed build does not intentionally replace `dist`.

```sh
npm run build
LEDGER_DB="/absolute/path/to/shared-ledger.db" node scripts/mcp-call.mjs server_info
```

Replace the database path with the single file you intend all apps to share.
The helper starts the compiled server, calls `server_info`, prints the result
and exits. A fresh installation can initialize a new database. If startup
refuses an existing database, do not delete it to get past the refusal; keep
the file and its `-wal` and `-shm` companions and report the error.

To register the first client from this checkout, run
`node scripts/cli.mjs setup claude --database /absolute/path/to/shared-ledger.db`
with the same path and your client name. Setup saves this checkout's
`dist/index.js` in the client settings. Keep the checkout in place and run
`npm test` and development builds in a separate copy.

The example sets `LEDGER_DB` for one command. Set it again when running
`npm start --silent` to serve the same database over stdio. Use
`npm start --silent -- --help` to see CLI options without opening a database.

### Upload evidence from a file

For direct file uploads in a trusted local MCP connection, set
`LEDGER_ATTACHMENT_DIR` in the Ledger server's environment to an existing
absolute directory reserved for evidence and restart that server.
`add_attachment_from_file` accepts a relative `path`, the file's
`expected_sha256`, and a stable `request_id`, along with the usual attachment
owner and name. It returns the stored byte count and SHA-256. The file must be
regular UTF-8 text of at most 16 MiB. Use a file with no hard links and
a path free of symlinks inside that directory. Keep the same arguments
to retry even after removing the staging file.

For shell access, the helper can upload directly from disk and print
the resulting attachment metadata. Use `server` from `doctor` and `db_path`
from the connected client's `server_info`. Check that its commit and database
match `doctor`. Replace the example paths and ledger ID before running.
The example uses a global npm install. For a versioned install, set
`package_dir` to `"$release/node_modules/bug-ledger-mcp"`. For a built
source checkout, set it to the checkout root.

```sh
package_dir="$(npm root -g)/bug-ledger-mcp"
LEDGER_MCP_SERVER="/absolute/path/to/installed/dist/index.js" \
LEDGER_DB="/absolute/path/to/current-ledger.db" \
node "$package_dir/scripts/mcp-call.mjs" add_attachment \
  '{"ledger_id":"L-example","name":"evidence.txt","actor_id":"reviewer","request_id":"evidence-01"}' \
  --content-file "/absolute/path/to/evidence.txt"
```

The client reads up to 16 MiB of UTF-8 and verifies the returned hash and byte
count. Use `--expect-sha256` and `--expect-bytes` when the artifact already has a
known checksum or size. Keep the metadata and file bytes identical on a retry.

### Register a source build

Once the built server and initialized database are ready, register their paths.

```sh
npm run mcp:install -- claude --server "/absolute/path/to/ledger/dist/index.js" --database "/absolute/path/to/shared-ledger.db"
```

Use the actual compiled server file from that built copy. Both files must exist.
The source installer requires absolute paths. Flags take precedence over
`LEDGER_MCP_SERVER` and `LEDGER_DB`. An omitted path defaults to the one
shared by registered clients. Conflicting paths fail even on a repeat install.
New registrations require the configured database to exist when the server starts.
Installation checks file access and the database's Ledger header, but does not
verify database integrity, server compatibility or connectivity. Connect the
app and check `server_info` before starting work. Close the app before changing
its settings. For file-based installations, the installer retains the displaced
settings in a private recovery directory and prints its path. If another app
changes settings during installation, compare that copy with the current file
before replacing either. An app that keeps an already-open settings file may
write to the retained copy later, so review it before deleting it. Codex uses
its own `codex mcp add` command rather than this file-based recovery. The file
can be briefly absent while it is replaced, so a running app may observe it as
missing.

Setup verifies the database before registering a client. If registration
fails after a new database is initialized, inspect the saved settings and
reuse the reported path with `--database`, even when adding a different client.

Keep the installed copy unchanged while clients use it.

## Updates and backups

Editing source, building a server, choosing its path in app settings, restarting
an app, and upgrading a database are separate actions. Restarting an app does
not choose a newer release or change its database path. It reconnects using its
saved settings and the code at the configured server path.

Develop and test in a separate checkout. Prepare a verified release, then choose
when to update saved server paths and reconnect clients. Do not rebuild files
that new connections may still be using.

Check `npm view bug-ledger-mcp@latest version` against the version in the
connected client's `server_info`. If the client already runs that release
or a newer development build, skip the npm update. To keep rollback
available, install the target in a fresh directory. Keep both directories
while clients use them. Skip the install commands for a built source checkout.

```sh
version=$(npm view bug-ledger-mcp@latest version) &&
release="$HOME/.local/ledger/$version" &&
mkdir -p "$HOME/.local/ledger" &&
mkdir "$release" &&
npm install --prefix "$release" "bug-ledger-mcp@$version" &&
ledger="$release/node_modules/.bin/bug-ledger-mcp" &&
"$ledger" --version
```

Stop if any command fails. If the directory already exists, check its
version and build before using it. Leave installations in use untouched.
In the same shell, run `"$ledger" build-native` on Alpine or any platform
without bundled helpers. Use this exact command so the helpers are built
in the new installation. Then run `"$ledger" doctor` on all platforms.

For a built source checkout, run
`node scripts/cli.mjs doctor` from that checkout, substitute `node scripts/cli.mjs`
for `"$ledger"` below and give `upgrade` an explicit `--server /absolute/new/dist/index.js`.

The available flags depend on the CLI you invoke. The published 0.5.0 CLI
supports `doctor`, `doctor --running-commit COMMIT`, `backup`, `upgrade` and
`rollback`. The 0.6.0 CLI also supports `--commit`, `doctor --probe` and
`backup --deep`. Check `"$ledger" --help` for development builds that still
report 0.5.0.

The 0.6.0 CLI checks the actual database location separately from its startup
probe. Doctor, upgrade and rollback reject a target whose `dist/` contains
the database. If a saved release has this problem, make a backup and use
`rollback --server` with a separate, compatible release. Repairing only the
database guard keeps each client's saved server path, including symlinks.

1. Check the database path, schema, ledger count and registered clients in
   the doctor output. Record the old `server` path for rollback. Doctor reads
   global settings and cannot see project overrides. With the 0.6.0 CLI,
   optionally run `"$ledger" doctor --probe`. It starts the configured server with each
   distinct saved Node command on a temporary empty database. It checks
   the build, schema and database path, then removes the temporary files.
   `startup_probe` reports `passed` or `skipped` on success. You can combine
   `--probe` with `--running-commit`. With or without a probe, doctor warns
   on stderr if a client's saved `LEDGER_ATTACHMENT_DIR` fails to resolve to
   an existing absolute directory. A successful startup does not test file
   uploads. Only the client can confirm its live connection. Once doctor
   prints its JSON report, it lists missing database guards, mismatched
   running builds and disabled clients together on stderr. Any of these
   makes doctor exit with status 2, even if a client is disabled on purpose.
2. Close clients and stop writers. Keep the old installation. Run
   `"$ledger" upgrade` to switch registered clients in the active profiles.
   A switch makes a verified backup and tests the new server on a disposable
   copy before changing settings. Allow space for two database copies.
   Selecting the current path only repairs missing database safeguards.
3. Restart each client. Compare its `server_info` database path with doctor
   and run `"$ledger" doctor --running-commit COMMIT` using the reported
   commit. If the commit is `unknown` or ends in `-dirty` or `-status-unknown`,
   doctor warns even on a match. Local builds can share those labels.
   Compare `version` and `built_at` with the configured server's
   `dist/build-info.json`. Restart any client still running the old build.
4. If you must switch back, close clients and run
   `"$ledger" rollback --server /absolute/old/dist/index.js` with the saved
   path. If `upgrade` could not verify the previous build identity, repair
   that installation first. Rollback checks compatibility with current data
   and keeps newer writes. It can reunite clients using different releases of one database.
   It refuses conflicting database paths.

**After the switch**, use `"$ledger" setup` with the client name to add
another client. Use the same release for doctor and backup. Switching
clients leaves the global `bug-ledger-mcp` command on your PATH unchanged.
When server paths differ, the 0.6.0 `doctor` warning shows both paths and
the available versions and commits. Compare them before switching.
`upgrade` selects its target even if it is older. In a
new shell, run the new release's `node_modules/.bin/bug-ledger-mcp` by
its full path.

For a standalone backup at any time, run `"$ledger" backup`. Even after a
client stops the server, the [write-ahead log](https://www.sqlite.org/wal.html)
can contain committed work missing from the main file. The command includes
those writes and checks schema, integrity, foreign keys and ledger count.
Verified backups are kept under `~/.ledger/backups/`. Each backup is a full
copy of the database, so after every new backup is verified, Ledger keeps only
the newest backup folder it made (`ledger-<milliseconds>-<random>` with a
finished `ledger.db`) and removes older ones. It never removes anything when the
new backup fails verification, and it never touches other files or folders
there, such as a copy you saved yourself; keep a copy you want to last under its
own name. The CLI reports the new file's size in bytes on stderr when
available. Actual disk usage can differ. The verified path stays on stdout.

The 0.6.0 CLI closes the source connection before verifying the copy. It can
back up a read-only database if SQLite can read its current state, including
any required sidecars. It syncs the file and its directory entries before
reporting success. If directory sync fails after the rename, keep the reported
copy and retry the backup before relying on it.

With the 0.6.0 CLI, `"$ledger" backup --deep` also checks the stored length and
hash of every attachment, including task notes. It reads the attachment bodies
from the snapshot and takes extra time for large collections. A mismatch
reports the attachment ID and leaves the incomplete `ledger.partial` file
in place. Only a verified snapshot becomes `ledger.db`.

Settings are replaced one file at a time. On a failed switch the installer
attempts to undo completed changes. If interrupted, check the printed recovery
paths and run `doctor` before reopening clients. If clients use different
releases of the same database, use `rollback --server` as above. If the
database paths differ, keep writers stopped and verify each client's
`LEDGER_DB`. Switching releases cannot merge data. Keep both versions and
all settings copies until the result is verified. Each recovery copy can contain
the complete client settings, including other servers' credentials. Keep
these copies private.

### Switch every registered client to a verified database copy

Stop writers. Keep the original and its backup. Use a separate destination
outside `node_modules` and `~/.ledger/backups`. From the compatible release,
preview `bug-ledger-mcp switch-database --from OLD --database NEW` using
absolute file paths. Both files must already exist. For a schema upgrade,
include `--server /new/release/dist/index.js` and `--copy-sha256 HASH`
using `copy_sha256` from the successful upgrade. Keep the upgraded file
unopened until the switch so its checksum still matches.

Compare the listed active profiles with the apps you use. Disabled entries
stay disabled. Check inactive profiles, custom launches and other accounts
separately. The command only edits the listed registrations. Close every
client and repeat the preview command with `--confirm-writers-paused`.
Ledger verifies a backup, probes the selected release on a temporary copy
and compares the original rows again while holding writer locks. Large
databases take extra time and space. For upgrades, it backs up both files.
A changed row or an open guarded client prevents the switch.

If interrupted between settings files, keep both databases and all backups.
With writers still stopped, repeat the preview with the same two paths and
an explicit `--server`. The command can finish a partial switch if the copies
still match. If they diverged, preserve both for reconciliation. Run `doctor`
and compare each restarted client's `server_info` path before resuming writes.

Do not rename or hard-link an open database. Updated Ledger processes for the
same operating-system account coordinate by file identity and refuse an active
or unverified alternate name, because SQLite WAL files follow the name. If this
happens, stop all writers and preserve the original database path, its WAL and
shared-memory files, and the identity guard named in the error until they have
been inspected. The guard is in the account's home directory and requires that
directory to be writable. It cannot protect against older Ledger versions,
other SQLite programs, or removal of its files while Ledger is running. Stop
all older processes before starting a release with this guard.

A server and its maintenance commands require their own database schema.
If the file is newer, keep it and use a compatible release. If the CLI on
your PATH differs from the registered release, run that release's `doctor`
to check compatibility before backing up or switching clients. Neither
`upgrade` nor `rollback` converts a database.

Before upgrading an older file, pause all writers and keep them paused
through the switch. Make a backup with a compatible release if available.
Otherwise, open the existing database in the [SQLite CLI](https://www.sqlite.org/cli.html)
and use `.backup` with a new filename in a private directory. Copying the
`.db` alone can lose committed records still in the
[write-ahead log](https://www.sqlite.org/wal.html).

Open the backup separately. Check that `PRAGMA integrity_check` returns
`ok`, `PRAGMA foreign_key_check` returns no rows, and `PRAGMA user_version`
and known recent records match the original. Stop if any check fails.

Only a [source checkout](#install-from-source) includes the copy script
for identified schemas 13 through 19. Build it and read
`node scripts/upgrade-db.mjs --help`. Use the original as the source and
a separate new path for the schema-20 database. Keep the backup and wait for
successful verification before switching every app to the new build and
database together. Never restore an old backup merely to install new features.
Once new writes have reached an upgraded or restored copy, the original
can be out of date. Keep only one copy active. If both accept writes,
different reports can receive the same ledger and bug IDs.

Ledger builds the copy in a private `.ledger-upgrade-*` directory next
to the destination. Only after comparing the original records, closing
SQLite and syncing the verified file does Ledger create the requested
name. This requires a filesystem that supports hard links. Ledger never
overwrites an existing destination.

If the command stops before reporting success, keep the staging directory,
destination and SQLite sidecars together. Never use `ledger.partial` as
a database. An interruption during publication can leave two names for
one file. Ledger refuses to open it. If the original is still current,
keep writers paused and retry with a new destination.
If any client wrote to the copy, pause all writers and reconcile the two
databases before switching clients.

Ledger uses SQLite transactions, stale-revision checks and durable commit
settings to reduce lost updates and preserve acknowledged writes. These do not
replace backups or make storage failures impossible. If an agent receives a
revision or ownership conflict, it must reread the record before deciding again.
If a paginated read reports a stale cursor, restart that search without it.

## When something goes wrong

If a command cannot open the registered `LEDGER_DB`, check the reported
file and its permissions. Setup cannot redirect a broken registration.
If the database moved, stop all writers and verify the file and its SQLite
sidecars before correcting `LEDGER_DB` in every affected client's settings.
Run `doctor`, restart the clients and confirm the path in `server_info`.

If SQLite reports `SQLITE_READONLY`, reads may still work. Opening Ledger
does not grant write access to a read-only database. If writes are intended,
stop all clients and check owner access to the database, its directory and
any `-wal`, `-shm` and `-journal` files before restarting. Changing only
the main file can leave the database unusable. Keep all these files together.

If a Node installation was removed, close the clients. With the registered
server still present, preview `bug-ledger-mcp repair-node --node /path/to/node`.
Use a trusted absolute path. Add `--client NAME` to limit the repair to one
client. Only missing absolute commands named `node` in active profiles qualify.
Repeat with `--apply` to create a verified backup, run the server with the
replacement on a disposable copy and retain each previous settings file
before changing its command. The server path and environment stay unchanged.
Run `doctor --probe` before restarting.

If both Node and the registered release disappeared, restore Node or correct
the command field that `doctor` identifies in each settings file before a
rollback. Leave `LEDGER_DB` unchanged. A rollback keeps each client's Node
command. You can still run `backup` from a working installation if the
registered database is accessible.

If the registered Ledger release is missing but Node still works, close
clients and stop writers. Use `rollback --server` with the absolute path to
a compatible release's `dist/index.js`, even for a newer version. This
switches the active registrations and keeps the current database.

Start by asking the connected LLM for `server_info`, the tool name, the arguments
that failed and the exact error. Keep evidence of a failed request before
retrying it. A response can fail after a database write has committed, so check
whether the record or change already exists before repeating a write.

For `report_bug`, `append_bug_note`, `append_ledger_note` and `add_attachment`,
provide an optional caller-generated `request_id` of at most 128 UTF-16 code units.
After an uncertain response, repeat the original arguments, including the ID
and actor, to recover the original result. Within the same ledger and operation,
changing the arguments or actor returns `REQUEST_ID_CONFLICT`. Choose a new ID
for new work. Without an ID, check what was stored before repeating the call.

The same retry protection is available for `close_ledger`, `reopen_ledger`,
`add_bug_reference` and `add_related_link`. Supply an `actor_id` with the
request ID for ledger closure and reopening. A replay returns the historical
result, even if another worker later changed the ledger or removed the link.
Use `ledger_summary` to check whether the ledger is currently open or closed.
Without a request ID, a delayed retry can reverse that later decision.

**After a move, retry at the original address.** Keep the original ledger
and record IDs, even if a legacy bug number changed. Reference keys belong
to `source.ledger_id` and related link keys to `left.ledger_id`. Changing
the ledger that scopes a key can duplicate evidence or recreate a removed
link. On `BUG_MOVED`, read the bug using `current_ledger_id` and
`current_bug_id` before making a new write.

For `add_list_item`, pair `request_id` with `expected_ledger_id` for both tasks
and nested lists. Reuse the original arguments and actor after a lost reply.
A replay returns the original IDs even if the list moved. A fresh insert with
the wrong ledger fails with `LIST_MOVED`. To reject intervening edits too,
pass `list.revision` from `list_items` as `expected_list_revision`. Use the
returned `list_revision` for the next guarded insert. A replay returns the
revision at insertion. Keyed inserts without a revision guard omit it.
Both guards also work without a retry key. An unkeyed repeat creates another item.

For task removal, completion, reopening and assignment, use the optional
ownership and list-revision guards described by the tools. Read the owner and
revision together before deciding; an intervening move or list change then
rejects the guarded operation. Unguarded calls retain their previous behavior.

Diagnostics append to private monthly files at
`~/.ledger/logs/ledger-YYYY-MM.jsonl`, using UTC months. Entries include available
time, process/request, tool, build, database and error details. Failed calls also
include available client/actor labels, target IDs, elapsed server time and
validation field paths. Group repeated input errors by `process_instance`, `tool`,
`error.code` and the paths in `error.validation_issues`. A code of
`sdk_validation` marks a field path recovered from SDK error text. Unsupported
`server/discover` calls with code -32601 are logged as `discovery_probe`.
Unexpected handler errors retain a bounded stack.
Client and actor labels are self-reported. Reuse `actor_id` exactly, including
case and surrounding spaces. A different spelling changes attribution and
cannot establish independent review.
Normal successful calls and idle exits are not logged. A disconnect with
unfinished calls is recorded, but does not prove whether a write committed.
Full request bodies, attachments and evidence are omitted, although error text
can contain user input. Keep these files private when inspecting or sharing them.

If a monthly file matches the requested database path, is an open Ledger
database or has a SQLite header, Ledger skips the append and reports
`UNSAFE_LOG_TARGET` on stderr. Logging is best effort. Early startup failures,
sudden process termination or a failed log write may leave no entry.
Files have no automatic retention policy or total disk ceiling, so manage their
storage. A missing log entry does not establish what happened.

## Tool index

![Bugs, tasks and queue entries all support adding and searching notes. Only queue entries offer reservations.](Ledger%20Capability%20Map.svg)

The diagram compares built-in operations. A reservation covers one queue
entry. It leaves the linked bug or task available to other agents.
Use the index to find a tool by workflow, then check its inputs on the
connected server.

| Workflow | Tools |
| --- | --- |
| Connect and get help | `server_info`, `how_to_use_this_mcp` |
| Open and close audits | `create_ledger`, `find_ledgers`, `close_ledger`, `reopen_ledger` |
| Plan and monitor work | `ledger_summary`, `project_summary`, `summarize_ledgers`, `remaining_work`, `hotspots`, `list_bug_changes`, `tag_cloud` |
| Organize projects | `create_project`, `find_projects`, `get_project`, `update_project`, `link_child_project`, `unlink_child_project`, `link_project_ledger`, `unlink_project_ledger`, `list_project_ledgers` |
| Leave audit or project notes | `append_ledger_note`, `list_ledger_notes`, `append_project_note`, `list_project_notes` |
| Check for duplicates | `find_similar_to_draft`, `find_similar_to_bug`, `find_similar_titles`, `find_overlapping_bugs`, `find_cross_ledger_duplicates`, `mark_duplicate` |
| File, review and fix bugs | `report_bug`, `append_bug_locations`, `verify_bug`, `set_bug_work`, `resolve_bug`, `reopen_bug`, `correct_bug`, `move_bug` |
| Find and read findings | `list_bugs`, `search_bugs`, `get_bugs`, `get_bugs_across_ledgers`, `get_compact_bugs`, `read_bug_field`, `read_bug_fields` |
| Read and add bug notes | `append_bug_note`, `list_bug_notes`, `read_bug_note` |
| Check file coverage | `add_files`, `list_files`, `assign_files`, `mark_files_done`, `reset_files` |
| Trace decisions and relationships | `search_prior_work`, `add_bug_reference`, `list_bug_references`, `remove_bug_reference`, `add_related_link`, `list_related_links`, `remove_related_link` |
| Organize work lists | `create_list`, `list_lists`, `get_list_tree`, `list_items`, `add_list_item`, `get_list_item`, `read_list_item_field`, `assign_lists`, `move_list_item`, `move_item_across_ledgers`, `remove_list_item`, `remove_list` |
| Track tasks | `search_tasks`, `edit_task`, `assign_list_items`, `set_item_tags`, `mark_list_items_done`, `reopen_list_items`, `append_task_note`, `list_work_history` |
| Store and inspect evidence | `add_attachment`, `add_attachment_from_file` (optional), `list_attachments`, `search_attachments`, `read_attachment` |
| Inspect queues | `list_queues`, `list_queue_items`, `get_queue_item`, `find_queue_items` |
| Read a matching queue note or feedback reply | `read_follow_up_note` |
| Dispatch and finish work | `create_queue`, `enqueue_queue_item`, `take_queue_item`, `release_queue_item`, `park_queue_item`, `resume_queue_item`, `finish_queue_item`, `append_queue_item_note` |
| Report and triage Ledger feedback | `report_mcp_feedback`, `list_mcp_feedback`, `get_mcp_feedback`, `append_mcp_feedback_note`, `triage_mcp_feedback` |

## Development

Use a checkout that is separate from the installed server used by LLM apps.
`npm test` builds, type-checks and runs the unit tests. Test workers clear
inherited Git, Ledger and client profile settings and use temporary homes.
`npm run itest` builds and exercises the compiled MCP server in a temporary
Git repository with its own database and guard files. If you set
`LEDGER_ATTACHMENT_DIR`, the integration test uses a temporary upload
directory. Both commands require Git and replace the checkout's `dist` files.

Releases ship prebuilt helpers. `npm run prebuilds` builds them on an Apple
Silicon Mac with Docker running: both macOS architectures locally, Linux arm64
and x64 in `node:22-bullseye` containers (glibc 2.31, with the database file
helper linked statically), and the SQLite module for older Linux in UBI 8
(`scripts/build-sqlite.sh`). Rebuild after updating `better-sqlite3`, either
C source, `scripts/build-native.mjs`, `scripts/build-prebuilds.mjs` or
`scripts/build-sqlite.sh`. The build records the source and script checksums
as comments in `prebuilds/SHA256SUMS`. Packing refuses older manifests or
changed inputs. Keep `prebuilds/` out of Git.

The helper build shares the checkout's build lock. It stages the entire set
and computes checksums before replacing `prebuilds/`. Each successful
replacement keeps the previous set under
`.ledger-build/prebuilds-*/previous-prebuilds/` and prints its path. Allow
space for these copies. After an interruption, check this directory and
`prebuilds/` before clearing a stale lock. Restore the previous directory if
the replacement never reached `prebuilds/`.

The prepack check for `npm pack` and `npm publish` verifies the helpers,
checksums and SQLite versions. It refuses unexpected files in `prebuilds/`
and top-level `dist/*.js` files absent from the fresh build. Preserve any
reported files outside those directories before retrying. Ordinary builds
still retain local extras. Set `LEDGER_ALLOW_DIRTY_PACK=1` for a local test
package to waive only the clean commit requirement.

`npm run db:empty` is a destructive maintenance reset. Read
`npm run db:empty -- --help` without rebuilding or opening a database.
The reset checks for explicit confirmation and an existing absolute path,
then rebuilds this checkout before opening the database.
It refuses before deleting any rows if `ledger_scan_fingerprints`,
`ledger_record_notes` or `ledger_project_note_receipts` contains data.
This keeps scan history, queue and feedback notes, and project note
receipts together with the records they reference.
Task notes share the existing attachment reset behavior. The reset does
not securely erase storage. Do not use it on data you intend to keep.
If the reset commits but its WAL checkpoint fails, the JSON result reports
`status: "empty"`, deletion counts and `checkpoint: "pending"`, and the command
exits with an error. Follow its checkpoint recovery instruction; do not repeat
the reset, which could delete newly added records.
