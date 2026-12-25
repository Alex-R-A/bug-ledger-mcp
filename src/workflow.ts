import type { Db } from "./db.js";
import { resolutionCommit } from "./git.js";
import { publicBugId, resolveBugSeq, resolveBugRef, type BugRef } from "./identity.js";
import {
  assertCompatibleCaptureModes, dedupeLocationAnchors, dedupeLocations, resolveAndCapture,
  type FileReadCache, type LocationAnchorInput, type CapturedLocation,
} from "./locations.js";
import {
  addBug, prepareBugWriteRequest, appendBugNote, bugEvidenceCounts, duplicateEvidenceReader, closeBug, closeLedger, createLedger, editBug,
  getBug, getBugsBatch, getLedger, makeCanonicalResolver, requireBugRevision, incrementBugRevision, reopenLedger, requireOpenLedger, requireEditLogCapacity, requireWorkActor, setBugWorkFields,
  type AddBugArgs, type EditBugArgs, type ReproductionInput, type ReportedBugResult,
} from "./ops.js";
import { assertWellFormedText, LedgerError, RESOLUTIONS, normalizeEnum, nowIso, parseEnum, stringifyJsonValue } from "./util.js";
import { executeWriteWithReceipt, lookupWriteReceipt, prepareWriteRequest } from "./write-receipts.js";

// Caller-supplied request IDs recover additive writes after lost responses.
// Revision-controlled mutations continue to use expected_revision.

// Shared skeleton for the revision-controlled mutation wrappers: take the write
// lock, assert the caller's expected_revision, run the mutation, and advance the
// revision ONLY when the mutation actually changed something. Centralizing the
// conditional bump makes the gated increment the single path, so no wrapper can
// re-introduce an unconditional increment on a desired-state no-op (which would
// invalidate other clients' reads with a spurious REVISION_CONFLICT). The callback
// returns mutated plus whatever extra response fields the wrapper adds. correctBug
// stays bespoke because it combines editBug with two correction-only field families
// and advances one revision for their combined change set.
function revisioned<T extends Record<string, unknown>>(
  db: Db,
  ledgerId: string,
  bugId: string,
  expectedRevision: number,
  fn: (seq: number) => { mutated: boolean; result: T },
): { bug_id: string; revision: number } & T {
  return db.transaction(() => {
    getLedger(db, ledgerId);
    const seq = resolveBugSeq(db, ledgerId, bugId);
    requireBugRevision(db, ledgerId, seq, expectedRevision);
    const { mutated, result } = fn(seq);
    const revision = mutated ? incrementBugRevision(db, ledgerId, seq) : expectedRevision;
    return { bug_id: publicBugId(db, ledgerId, seq), revision, ...result };
  }).immediate();
}

export function createLedgerIntent(db: Db, args: {
  project_key: string;
  repo_path: string;
  name: string;
  tags?: string[];
  model?: string;
  bug_prefix?: string;
}) {
  // Effect-idempotent: uniqueness of (project_key, repo_path, name) prevents a retry after
  // a lost response from creating a second ledger. The retry returns
  // LEDGER_NAME_TAKEN and recovers the original through find_ledgers.
  return createLedger(db, args);
}

export function reportBug(db: Db, args: {
  ledger_id: string;
  request_id?: string;
  title: string;
  location: LocationAnchorInput;
  additional_locations?: LocationAnchorInput[];
  code_path: string;
  invariant: string;
  failure: string;
  reproduction: ReproductionInput;
  evidence: string;
  smallest_safe_fix: string;
  severity: string;
  confidence: string;
  categories: string[];
  tags?: string[];
  false_positive_risk?: string;
  possible_duplicate_note?: string;
  actor_id: string;
  model?: string;
  verdict?: "confirmed" | "partial" | "refuted";
  verdict_rationale?: string;
  counter_evidence?: string;
  blind_review?: boolean;
}) {
  for (const [index, location] of [args.location, ...(args.additional_locations ?? [])].entries()) {
    const field = index === 0 ? "location.path" : `additional_locations[${index - 1}].path`;
    if (typeof location?.path !== "string") throw new LedgerError("Each location requires a string path.", { code: "INVALID_LOCATION", field });
    assertWellFormedText(location.path, field);
  }
  const request = prepareBugWriteRequest(args);
  const previous = lookupWriteReceipt<ReportedBugResult>(db, request);
  if (previous !== undefined) return previous;
  const ledger = db.prepare("SELECT repo_path, status FROM ledgers WHERE id = ?")
    .get(args.ledger_id) as { repo_path: string; status: string } | undefined;
  if (!ledger) {
    throw new LedgerError(
      `No ledger with id "${args.ledger_id}". Use create_ledger to start an audit or find_ledgers to recover an existing ledger id.`,
      {
        code: "LEDGER_NOT_FOUND",
        field: "ledger_id",
        retry: "after_refresh",
        extra: { suggested_tools: ["create_ledger", "find_ledgers"] },
      },
    );
  }
  if (ledger.status === "closed") {
    // A matching writer can commit between the first receipt check and this read.
    const completed = lookupWriteReceipt<ReportedBugResult>(db, request);
    if (completed !== undefined) return completed;
    throw new LedgerError(
      `Ledger "${args.ledger_id}" is closed. Reopen it with reopen_ledger before reporting another bug.`,
      {
        code: "LEDGER_CLOSED",
        retry: "manual_decision",
        extra: { suggested_tools: ["reopen_ledger"] },
      },
    );
  }
  // File I/O before the transaction; addBug captures nothing further for a
  // pre-resolved location and runs its own immediate transaction for the insert.
  // Consecutive anchors share one bounded file-body cache. Evicted files can be
  // reread, with first-read hashes rejecting inconsistent captures.
  const readCache: FileReadCache = new Map();
  const [primaryAnchor, ...additionalAnchors] = dedupeLocationAnchors([
    args.location,
    ...(args.additional_locations ?? []),
  ]);
  let primary: CapturedLocation, additionals: CapturedLocation[];
  try {
    assertCompatibleCaptureModes(ledger.repo_path, [primaryAnchor, ...additionalAnchors]);
    primary = resolveAndCapture(ledger.repo_path, primaryAnchor, readCache);
    additionals = additionalAnchors.map((location) => resolveAndCapture(ledger.repo_path, location, readCache));
  } catch (error) {
    const completed = lookupWriteReceipt<ReportedBugResult>(db, request);
    if (completed !== undefined) return completed;
    throw error;
  }

  const addArgs: AddBugArgs = {
    ledger_id: args.ledger_id,
    request_id: args.request_id,
    title: args.title,
    location: primary,
    additional_locations: additionals,
    code_path: args.code_path,
    invariant: args.invariant,
    failure: args.failure,
    evidence: args.evidence,
    reproduction: args.reproduction,
    smallest_safe_fix: args.smallest_safe_fix,
    severity: args.severity,
    confidence: args.confidence,
    categories: args.categories,
    tags: args.tags,
    false_positive_risk: args.false_positive_risk,
    possible_duplicate_note: args.possible_duplicate_note,
    actor_id: args.actor_id,
    model: args.model,
    verdict: args.verdict,
    verdict_rationale: args.verdict_rationale,
    counter_evidence: args.counter_evidence,
    blind_review: args.blind_review,
  };
  const status = args.verdict === undefined ? "pending" : parseEnum(args.verdict, ["confirmed", "partial", "refuted"], "verdict");
  if (request) return addBug(db, addArgs, { request, return_receipt_result: true });
  const added = addBug(db, addArgs) as {
    bug_id: string;
    ledger_id: string;
    existing_bugs_on_same_file: unknown[];
    existing_bugs_on_same_file_total: number;
  };
  return {
    ...added,
    revision: 1,
    // With an initial verdict the bug is born verified (verifier = reporter,
    // self_verified true); status echoes the landed verdict, not "pending".
    status,
    self_verified: status !== "pending",
    // Echo the resolved coordinates (already captured above) so a snippet anchor can be
    // confirmed from the response without a follow-up get_bugs. Dedupe with the same helper
    // addBug uses for storage, so the echo always reflects exactly what was persisted.
    locations: dedupeLocations([primary, ...additionals]).map((l, i) => ({
      primary: i === 0,
      path: l.path,
      start_line: l.start_line,
      end_line: l.end_line,
      truncated: l.truncated,
      ...(l.metadata_only ? { metadata_only: true as const } : {}),
    })),
  };
}

type EvidenceCounts = ReturnType<typeof bugEvidenceCounts>;

function requireEvidence(db: Db, ledgerId: string, seq: number, expected?: EvidenceCounts, groupToken?: string) {
  if (groupToken !== undefined) {
    const uid = db.prepare("SELECT uid FROM bugs WHERE ledger_id=? AND seq=?").pluck().get(ledgerId, seq) as string;
    if (duplicateEvidenceReader(db)(uid).token !== groupToken) {
      throw new LedgerError("Duplicate group or evidence changed. Read duplicate_evidence again and review the group before deciding.", {
        code: "EVIDENCE_CHANGED", field: "expected_duplicate_evidence_token", retry: "after_refresh",
        extra: { suggested_tools: ["get_compact_bugs", "search_bugs"] },
      });
    }
  }
  if (expected === undefined) return;
  const current = bugEvidenceCounts(db, ledgerId, seq);
  if (expected.notes !== current.notes || expected.attachments !== current.attachments) {
    throw new LedgerError("Evidence changed. Review list_bug_notes and list_attachments before deciding again.", {
      code: "EVIDENCE_CHANGED", field: "expected_evidence_counts", retry: "after_refresh",
      extra: { current_evidence_counts: current, suggested_tools: ["list_bug_notes", "list_attachments"] },
    });
  }
}

// verify_bug and resolve_bug record a verdict through this one call, so a verdict
// that arrives with a closure is checked, attributed and logged like any other.
function recordVerdict(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  actor_id: string;
  verdict?: string;
  rationale?: string;
  counter_evidence?: string;
  severity?: string;
  categories?: string[];
}): boolean {
  const edited = editBug(db, {
    ledger_id: args.ledger_id,
    bug_id: args.bug_id,
    actor_id: args.actor_id,
    verdict: args.verdict,
    verdict_rationale: args.rationale,
    counter_evidence: args.counter_evidence,
    severity: args.severity,
    categories: args.categories,
  }) as { changed: string[] };
  return edited.changed.length > 0;
}

export function verifyBug(db: Db, args: {
  expected_evidence_counts?: EvidenceCounts;
  expected_duplicate_evidence_token?: string;
  ledger_id: string;
  bug_id: string;
  expected_revision: number;
  actor_id: string;
  verdict: "confirmed" | "partial" | "refuted";
  rationale: string;
  counter_evidence: string;
  severity?: string;
  categories?: string[];
}) {
  return revisioned(db, args.ledger_id, args.bug_id, args.expected_revision, (seq) => {
    requireEvidence(db, args.ledger_id, seq, args.expected_evidence_counts, args.expected_duplicate_evidence_token);
    return { mutated: recordVerdict(db, args), result: { verdict: args.verdict } };
  });
}

export function markDuplicate(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  canonical_bug_ref: BugRef;
  expected_revision: number;
  expected_target_revision: number;
  actor_id: string;
}) {
  return db.transaction(() => {
    try {
      getLedger(db, args.ledger_id);
      const sourceSeq = resolveBugSeq(db, args.ledger_id, args.bug_id);
      requireBugRevision(db, args.ledger_id, sourceSeq, args.expected_revision);
      if (args.canonical_bug_ref == null) throw new LedgerError("canonical_bug_ref requires ledger_id and bug_id.", { code: "INVALID_BUG_REF", field: "canonical_bug_ref" });
      const edited = editBug(db, {
        ledger_id: args.ledger_id, bug_id: args.bug_id, actor_id: args.actor_id,
        duplicate_of: args.canonical_bug_ref, expected_revision: args.expected_revision,
        expected_target_revision: args.expected_target_revision,
      });
      const source = resolveBugRef(db, { ledger_id: args.ledger_id, bug_id: args.bug_id }, "bug_id");
      return { bug_id: edited.bug_id, revision: edited.revision!, canonical_bug_ref: makeCanonicalResolver(db)(source.uid).ref };
    } catch (error) {
      if (error instanceof LedgerError && error.field === "duplicate_of") error.field = "canonical_bug_ref";
      throw error;
    }
  }).immediate();
}

type ResolutionInput =
  | { resolution: "fixed"; commit_hash?: string }
  | { resolution: "already_fixed"; commit_hash?: string; resolution_reason?: string }
  | { resolution: "wont_fix"; resolution_reason: string };

export function resolveBug(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  expected_revision: number;
  actor_id: string;
  verify_commit?: boolean;
  expected_evidence_counts?: EvidenceCounts;
  expected_duplicate_evidence_token?: string;
  // Judge a pending bug in the same call. All three together, or none.
  verdict?: "confirmed" | "partial";
  verdict_rationale?: string;
  counter_evidence?: string;
  work_patch?: {
    assigned_to?: string | null;
    work_state?: string | null;
    blocking_reason?: string | null;
  };
} & ResolutionInput) {
  // Git is external I/O. Pin the submitted revision before taking SQLite's writer lock.
  let commit = "commit_hash" in args ? args.commit_hash : undefined;
  if (commit !== undefined && args.resolution !== "wont_fix" && args.verify_commit !== false) {
    commit = resolutionCommit(getLedger(db, args.ledger_id).repo_path, commit, args.verify_commit);
  }
  return revisioned(db, args.ledger_id, args.bug_id, args.expected_revision, (seq) => {
    // Checked before the verdict gate so a sealed ledger keeps reporting
    // LEDGER_CLOSED; closeBug re-checks under the same transaction.
    requireOpenLedger(db, args.ledger_id, {});
    requireEvidence(db, args.ledger_id, seq, args.expected_evidence_counts, args.expected_duplicate_evidence_token);
    const bug = db.prepare("SELECT uid, verdict, duplicate_of_uid, verifier_actor, verified_at FROM bugs WHERE ledger_id = ? AND seq = ?")
      .get(args.ledger_id, seq) as { uid: string; verdict: string; duplicate_of_uid: string | null; verifier_actor: string | null; verified_at: string | null };
    if (bug.duplicate_of_uid !== null) {
      const canonical = makeCanonicalResolver(db)(bug.uid).ref;
      throw new LedgerError(
        `Bug ${publicBugId(db, args.ledger_id, seq)} is a duplicate of ${canonical.bug_id} in ledger ${canonical.ledger_id}. Resolve the canonical bug instead. If the duplicate classification is wrong, use correct_bug with an override reason.`,
        { code: "FORCE_REQUIRED", field: "bug_id", retry: "manual_decision",
          extra: { canonical_bug_ref: canonical, suggested_tools: ["resolve_bug", "correct_bug"] } },
      );
    }
    if (bug.verdict === "refuted") {
      throw new LedgerError(
        `Bug ${publicBugId(db, args.ledger_id, seq)} is refuted and cannot be resolved as a verified finding. Use append_bug_note for additional evidence, or correct_bug with an override reason if the verdict is wrong.`,
        { code: "BUG_NOT_VERIFIED", field: "bug_id", retry: "manual_decision",
          extra: { current_verdict: bug.verdict, suggested_tools: ["append_bug_note", "correct_bug"] } },
      );
    }
    const verdict = args.verdict === undefined ? undefined : parseEnum(args.verdict, ["confirmed", "partial"], "verdict");
    const judging = verdict !== undefined || args.verdict_rationale !== undefined || args.counter_evidence !== undefined;
    if (judging && bug.verdict !== "pending") {
      throw new LedgerError(
        `Verdict is already "${bug.verdict}", set by ${bug.verifier_actor ?? "unknown"} at ${bug.verified_at ?? "unknown"}. To close the bug under that verdict, repeat resolve_bug without verdict, verdict_rationale and counter_evidence. To replace the verdict, use correct_bug.`,
        { code: "VERDICT_ALREADY_SET", field: "verdict", retry: "manual_decision",
          extra: { current_verdict: bug.verdict, set_by: bug.verifier_actor, set_at: bug.verified_at, suggested_tools: ["resolve_bug", "correct_bug"] } },
      );
    }
    if (judging) {
      recordVerdict(db, {
        ledger_id: args.ledger_id, bug_id: args.bug_id, actor_id: args.actor_id,
        verdict, rationale: args.verdict_rationale, counter_evidence: args.counter_evidence,
      });
    } else if (bug.verdict !== "confirmed" && bug.verdict !== "partial") {
      throw new LedgerError(
        `Bug ${publicBugId(db, args.ledger_id, seq)} has verdict "${bug.verdict}". To judge and close it in one call, add verdict (confirmed or partial), verdict_rationale and counter_evidence to resolve_bug. To record the verdict alone, use verify_bug.`,
        {
          code: "BUG_NOT_VERIFIED",
          field: "bug_id",
          retry: "manual_decision",
          extra: { current_verdict: bug.verdict, suggested_tools: ["verify_bug"] },
        },
      );
    }
    const closed = closeBug(db, {
      ledger_id: args.ledger_id,
      bug_id: args.bug_id,
      actor_id: args.actor_id,
      resolution: args.resolution,
      commit_hash: commit,
      resolution_reason: "resolution_reason" in args ? args.resolution_reason : undefined,
    }) as { note?: string; commit_hash?: string | null };
    let workChanged = false;
    if (args.work_patch !== undefined) {
      const patch = args.work_patch;
      if (patch === null || typeof patch !== "object" || Array.isArray(patch)
          || Object.keys(patch).some((field) => !["assigned_to", "work_state", "blocking_reason"].includes(field))) {
        throw new LedgerError("work_patch must be an object containing only assigned_to, work_state, or blocking_reason.", {
          code: "INVALID_WORK_PATCH", field: "work_patch",
        });
      }
      if (!Object.values(patch).some((value) => value !== undefined)) {
        throw new LedgerError("Provide at least one work field to update.", {
          code: "EMPTY_CHANGE_SET", field: "work_patch",
        });
      }
      workChanged = setBugWorkFields(db, {
        ledger_id: args.ledger_id,
        bug_id: args.bug_id,
        actor_id: args.actor_id,
        assigned_to: patch.assigned_to,
        work_state: patch.work_state,
        blocking_reason: patch.blocking_reason,
      }).changed.length > 0;
    }
    return {
      // One revision covers the verdict, the closure and advisory work changes together.
      mutated: closed.note === undefined || workChanged || judging,
      result: {
        ...(verdict === undefined ? {} : { verdict }),
        resolution: args.resolution,
        // Report the hash closeBug actually stored, not the raw arg: a no-op
        // re-close retains the prior hash and a non-fixed resolution clears it.
        commit_hash: closed.commit_hash ?? null,
      },
    };
  });
}

export function reopenBug(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  expected_revision: number;
  actor_id: string;
  reason: string;
}) {
  return revisioned(db, args.ledger_id, args.bug_id, args.expected_revision, () => {
    // reopen forces past the resolution-axis guard, so it must reject a sealed
    // ledger explicitly here. Otherwise that same force would also satisfy the
    // closed-ledger guard, letting this normal tool mutate a sealed audit
    // (correct_bug is the only sanctioned write to a closed ledger).
    requireOpenLedger(db, args.ledger_id, {});
    const edited = editBug(db, {
      ledger_id: args.ledger_id,
      bug_id: args.bug_id,
      actor_id: args.actor_id,
      resolution: "open",
      force: true,
      reason: args.reason,
    }) as { changed: string[] };
    return { mutated: edited.changed.length > 0, result: { resolution: "open" as const } };
  });
}

type CorrectionChanges = Omit<EditBugArgs, "ledger_id" | "bug_id" | "actor_id" | "force" | "reason" | "expected_revision" | "expected_target_revision"> & {
  code_path?: string;
  invariant?: string;
  failure?: string;
  reproduction?: ReproductionInput;
  smallest_safe_fix?: string;
  resolution_reason?: string | null;
  commit_hash?: string | null;
};

function logCorrection(
  db: Db,
  ledgerId: string,
  seq: number,
  actorId: string,
  overrideReason: string,
  field: string,
  oldValue: unknown,
  newValue: unknown,
): void {
  if (!overrideReason.trim()) {
    throw new LedgerError("correct_bug requires a non-empty override_reason.", {
      code: "INVALID_OVERRIDE_REASON",
      field: "override_reason",
    });
  }
  requireEditLogCapacity(db);
  db.prepare(`
    INSERT INTO edit_log (
      ledger_id, bug_seq, at, actor, field, old_value, new_value,
      forced, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(ledgerId, seq, nowIso(), actorId, field, oldValue, newValue, overrideReason);
}

function applyResolutionCorrection(
  db: Db,
  ledgerId: string,
  seq: number,
  actorId: string,
  overrideReason: string,
  patch: Pick<CorrectionChanges, "resolution" | "commit_hash" | "resolution_reason">,
): string[] {
  if (patch.resolution === undefined && patch.commit_hash === undefined && patch.resolution_reason === undefined) {
    return [];
  }
  for (const field of ["commit_hash", "resolution_reason"] as const) {
    const value = patch[field];
    if (typeof value === "string") assertWellFormedText(value, `changes.${field}`);
  }
  const before = db.prepare(`
    SELECT resolution, commit_hash, resolution_reason, resolver_actor, resolved_at
    FROM bugs WHERE ledger_id = ? AND seq = ?
  `).get(ledgerId, seq) as {
    resolution: string;
    commit_hash: string | null;
    resolution_reason: string | null;
    resolver_actor: string | null;
    resolved_at: string | null;
  };
  const targetResolution = patch.resolution === undefined
    ? before.resolution
    : parseEnum(patch.resolution, RESOLUTIONS, "resolution");
  const sameDisposition = targetResolution === before.resolution;
  const targetHash = targetResolution === "fixed" || targetResolution === "already_fixed"
    ? (patch.commit_hash !== undefined ? patch.commit_hash : before.commit_hash)
    : null;
  const inheritedReason = sameDisposition ? before.resolution_reason : null;
  const targetReason = targetResolution === "open" || targetResolution === "fixed"
    ? null
    : (patch.resolution_reason !== undefined ? patch.resolution_reason : inheritedReason);

  if (targetResolution === "open" && (patch.commit_hash != null || patch.resolution_reason != null)) {
    throw new LedgerError("commit_hash names the commit that fixed a bug and resolution_reason says why it was closed, so an open bug cannot have them. To record which commit you examined, use append_bug_note. To close the bug, use resolve_bug.", {
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
      retry: "never",
    });
  }
  if (targetResolution === "wont_fix" && patch.commit_hash != null) {
    throw new LedgerError("wont_fix cannot carry a commit_hash.", {
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
      retry: "never",
    });
  }
  if (targetResolution === "fixed" && patch.resolution_reason != null) {
    throw new LedgerError("fixed cannot carry a resolution_reason; use already_fixed to record a reason.", {
      code: "INVALID_RESOLUTION_METADATA",
      field: "changes",
      retry: "never",
    });
  }
  if (targetResolution === "wont_fix" && !(targetReason ?? "").trim()) {
    throw new LedgerError("wont_fix requires resolution_reason.", {
      field: "changes.resolution_reason",
      example: { changes: { resolution: "wont_fix", resolution_reason: "intended behavior per product decision" } },
    });
  }

  const after = {
    resolution: targetResolution,
    commit_hash: targetHash,
    resolution_reason: targetReason,
  };
  const changed = (["resolution", "commit_hash", "resolution_reason"] as const)
    .filter((field) => before[field] !== after[field]);
  if (changed.length === 0) return [];

  const resolverActor = sameDisposition ? before.resolver_actor : targetResolution === "open" ? null : actorId;
  const resolvedAt = sameDisposition ? before.resolved_at : targetResolution === "open" ? null : nowIso();
  if (sameDisposition) {
    // Metadata corrections do not replace the actor who made the disposition.
    db.prepare("UPDATE bugs SET commit_hash=?, resolution_reason=? WHERE ledger_id=? AND seq=?")
      .run(targetHash, targetReason, ledgerId, seq);
  } else {
    db.prepare(`
      UPDATE bugs
      SET resolution=?, commit_hash=?, resolution_reason=?, resolver_actor=?, resolved_at=?
      WHERE ledger_id=? AND seq=?
    `).run(targetResolution, targetHash, targetReason, resolverActor, resolvedAt, ledgerId, seq);
  }
  for (const field of changed) {
    logCorrection(db, ledgerId, seq, actorId, overrideReason, field, before[field], after[field]);
  }
  // Legacy attribution may be older than the recorded lifecycle history.
  if (!sameDisposition) {
    for (const [field, value] of [["resolver_actor", resolverActor], ["resolved_at", resolvedAt]] as const) {
      if (before[field] !== null && before[field] !== value) {
        logCorrection(db, ledgerId, seq, actorId, overrideReason, field, before[field], value);
      }
    }
  }
  return changed;
}

function applyStructuredCorrections(
  db: Db,
  ledgerId: string,
  seq: number,
  actorId: string,
  overrideReason: string,
  changes: Pick<CorrectionChanges, "code_path" | "invariant" | "failure" | "reproduction" | "smallest_safe_fix">,
): string[] {
  for (const field of ["code_path", "invariant", "failure", "smallest_safe_fix"] as const) {
    const value = changes[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new LedgerError(`${field} must be non-empty.`, { code: "INVALID_FIELD", field: `changes.${field}` });
    }
    if (value !== undefined) assertWellFormedText(value, `changes.${field}`);
  }
  const repro = changes.reproduction;
  if (repro !== undefined && (!repro || !Array.isArray(repro.steps) || repro.steps.length === 0
    || repro.steps.findIndex(step => typeof step !== "string" || !step.trim()) !== -1
    || typeof repro.observed !== "string" || !repro.observed.trim()
    || typeof repro.expected !== "string" || !repro.expected.trim())) {
    throw new LedgerError("reproduction requires non-empty steps, observed, and expected.", {
      code: "INVALID_REPRODUCTION", field: "changes.reproduction",
    });
  }
  const requested = [
    ["code_path", changes.code_path],
    ["invariant", changes.invariant],
    ["failure", changes.failure],
    ["reproduction", changes.reproduction === undefined ? undefined : stringifyJsonValue(changes.reproduction, "changes.reproduction")],
    ["smallest_safe_fix", changes.smallest_safe_fix],
  ] as const;
  if (!requested.some(([, value]) => value !== undefined)) return [];
  const current = db.prepare(`
    SELECT code_path, invariant, failure, reproduction, smallest_safe_fix
    FROM bugs WHERE ledger_id = ? AND seq = ?
  `).get(ledgerId, seq) as Record<string, string | null>;
  const changed: string[] = [];
  for (const [field, value] of requested) {
    if (value === undefined || current[field] === value) continue;
    db.prepare(`UPDATE bugs SET ${field} = ? WHERE ledger_id = ? AND seq = ?`)
      .run(value, ledgerId, seq);
    logCorrection(db, ledgerId, seq, actorId, overrideReason, field, current[field], value);
    changed.push(field);
  }
  return changed;
}

export function correctBug(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  expected_revision: number;
  expected_target_revision?: number;
  actor_id: string;
  override_reason: string;
  changes: CorrectionChanges;
  verify_commit?: boolean;
}) {
  // Only pin a newly supplied commit. Leave historical references untouched.
  let commit = args.changes.commit_hash;
  if (typeof commit === "string" && args.verify_commit !== false) {
    try {
      commit = resolutionCommit(getLedger(db, args.ledger_id).repo_path, commit, args.verify_commit);
    } catch (error) {
      if (error instanceof LedgerError && error.field === "commit_hash") error.field = "changes.commit_hash";
      throw error;
    }
  }
  return db.transaction(() => {
    const ledger = getLedger(db, args.ledger_id);
    const seq = resolveBugSeq(db, args.ledger_id, args.bug_id);
    requireBugRevision(db, args.ledger_id, seq, args.expected_revision);
    if (args.expected_target_revision !== undefined && args.changes.duplicate_of == null) {
      throw new LedgerError("expected_target_revision is only accepted when setting a duplicate target.", { code: "INVALID_REVISION", field: "expected_target_revision" });
    }
    if (!Object.values(args.changes).some((value) => value !== undefined)) {
      throw new LedgerError("correct_bug requires at least one field to change.", {
        code: "EMPTY_PATCH",
        field: "changes",
        retry: "never",
      });
    }
    if (!args.override_reason.trim()) {
      throw new LedgerError("correct_bug requires a non-empty override_reason.", {
        code: "INVALID_OVERRIDE_REASON",
        field: "override_reason",
      });
    }
    requireWorkActor(args.actor_id);
    assertWellFormedText(args.override_reason, "override_reason");
    const {
      code_path,
      invariant,
      failure,
      reproduction,
      smallest_safe_fix,
      resolution,
      resolution_reason,
      commit_hash: _rawCommit,
      ...generalChanges
    } = args.changes;
    // Resetting to pending makes no assertion, so it carries no reasoning. Reject rather than
    // silently drop the supplied rationale/counter-evidence (which the pending reset nulls out).
    if (generalChanges.verdict !== undefined && normalizeEnum(generalChanges.verdict) === "pending"
        && (generalChanges.verdict_rationale !== undefined || generalChanges.counter_evidence !== undefined)) {
      throw new LedgerError("verdict_rationale and counter_evidence are not accepted with verdict=pending; resetting to pending clears any prior reasoning.", {
        code: "INVALID_VERDICT_METADATA",
        field: "changes",
        retry: "never",
      });
    }
    const hasGeneralChanges = Object.values(generalChanges).some((value) => value !== undefined);
    let edited: { changed: string[]; revision?: number } = { changed: [] };
    if (hasGeneralChanges) {
      try {
        edited = editBug(db, {
          ...generalChanges,
          ledger_id: args.ledger_id,
          bug_id: args.bug_id,
          actor_id: args.actor_id,
          expected_revision: args.expected_revision,
          expected_target_revision: args.expected_target_revision,
          force: true,
          reason: args.override_reason,
        });
      } catch (error) {
        if (error instanceof LedgerError && error.field === "duplicate_of") error.field = "changes.duplicate_of";
        throw error;
      }
    }
    const changed = edited.changed;
    changed.push(...applyResolutionCorrection(db, args.ledger_id, seq, args.actor_id, args.override_reason, {
      resolution,
      resolution_reason,
      commit_hash: commit,
    }));
    changed.push(...applyStructuredCorrections(db, args.ledger_id, seq, args.actor_id, args.override_reason, {
      code_path,
      invariant,
      failure,
      reproduction,
      smallest_safe_fix,
    }));
    // One correction request spends at most one revision, regardless of how many
    // independent field families changed inside this transaction.
    const revision = edited.revision !== undefined && edited.revision !== args.expected_revision
      ? edited.revision
      : changed.length > 0 ? incrementBugRevision(db, args.ledger_id, seq) : args.expected_revision;
    const needsReopen = ledger.status === "closed" && db.prepare(`SELECT 1 FROM bugs
      WHERE ledger_id=? AND seq=? AND resolution='open' AND duplicate_of_uid IS NULL AND verdict!='refuted'`)
      .get(args.ledger_id, seq) !== undefined;
    return { bug_id: publicBugId(db, args.ledger_id, seq), revision, changed,
      ...(needsReopen ? { reopen_ledger_required: true as const, suggested_tools: ["reopen_ledger"] as const } : {}) };
  }).immediate();
}

export function setBugWork(db: Db, args: {
  ledger_id: string;
  bug_id: string;
  expected_revision: number;
  actor_id: string;
  assigned_to?: string | null;
  work_state?: string | null;
  blocking_reason?: string | null;
}) {
  return revisioned(db, args.ledger_id, args.bug_id, args.expected_revision, () => {
    const result = setBugWorkFields(db, args);
    return { mutated: result.changed.length > 0, result };
  });
}

export const ASSIGN_BUGS_MAX = 1000;

/** One advisory assignment or work state for many bugs of one ledger, all or nothing:
 * a stale revision anywhere refuses the whole batch and names every stale bug. */
export function assignBugs(db: Db, args: {
  ledger_id: string;
  bugs: { bug_id: string; expected_revision: number }[];
  actor_id: string;
  assigned_to?: string | null;
  work_state?: string | null;
}) {
  requireWorkActor(args.actor_id);
  if (!Array.isArray(args.bugs) || args.bugs.length < 1 || args.bugs.length > ASSIGN_BUGS_MAX) {
    throw new LedgerError(`bugs must list between 1 and ${ASSIGN_BUGS_MAX} bugs.`, { code: "INVALID_BATCH", field: "bugs" });
  }
  if (args.assigned_to === undefined && args.work_state === undefined) {
    throw new LedgerError("Provide assigned_to, work_state or both.", { code: "EMPTY_CHANGE_SET" });
  }
  return db.transaction(() => {
    getLedger(db, args.ledger_id);
    const seen = new Set<number>();
    const entries = args.bugs.map(entry => {
      const seq = resolveBugSeq(db, args.ledger_id, entry.bug_id);
      if (seen.has(seq)) {
        throw new LedgerError("A bug is listed twice in bugs.", { code: "DUPLICATE_BUG_IN_BATCH", field: "bugs",
          extra: { bug_id: publicBugId(db, args.ledger_id, seq) } });
      }
      seen.add(seq);
      return { seq, expected: entry.expected_revision };
    });
    const stale = entries.flatMap(({ seq, expected }) => {
      try { requireBugRevision(db, args.ledger_id, seq, expected, "bugs"); return []; }
      catch (error) {
        if (!(error instanceof LedgerError) || error.code !== "REVISION_CONFLICT") throw error;
        return [{ bug_id: publicBugId(db, args.ledger_id, seq), expected_revision: expected,
          current_revision: (error.extra as { current_revision: number }).current_revision }];
      }
    });
    if (stale.length > 0) {
      throw new LedgerError(`${stale.length} of ${entries.length} bugs changed since they were read, so nothing was assigned. Read them again and decide before retrying.`, {
        code: "REVISION_CONFLICT", field: "bugs", retry: "after_refresh", extra: { stale_bugs: stale, suggested_tools: ["get_compact_bugs"] },
      });
    }
    const bugs = entries.map(({ seq, expected }) => {
      const bug_id = publicBugId(db, args.ledger_id, seq);
      const { changed } = setBugWorkFields(db, { ledger_id: args.ledger_id, bug_id, actor_id: args.actor_id,
        ...(args.assigned_to === undefined ? {} : { assigned_to: args.assigned_to }),
        ...(args.work_state === undefined ? {} : { work_state: args.work_state }) });
      return { bug_id, revision: changed.length > 0 ? incrementBugRevision(db, args.ledger_id, seq) : expected, changed };
    });
    return { changed_count: bugs.filter(bug => bug.changed.length > 0).length, bugs };
  }).immediate();
}

export function appendNoteIntent(db: Db, args: {
  ledger_id: string;
  request_id?: string;
  bug_id: string;
  actor_id: string;
  text: string;
}) {
  return appendBugNote(db, args);
}

export function closeLedgerIntent(db: Db, args: {
  ledger_id: string;
  request_id?: string;
  actor_id?: string;
}) {
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "close_ledger",
    request_id: args.request_id, actor_id: args.actor_id ?? "", payload: {} });
  return executeWriteWithReceipt(db, request, () => closeLedger(db, args));
}

export function reopenLedgerIntent(db: Db, args: {
  ledger_id: string;
  request_id?: string;
  actor_id?: string;
}) {
  const request = prepareWriteRequest({ ledger_id: args.ledger_id, operation: "reopen_ledger",
    request_id: args.request_id, actor_id: args.actor_id ?? "", payload: {} });
  return executeWriteWithReceipt(db, request, () => reopenLedger(db, args));
}

export function getBugs(db: Db, args: {
  ledger_id: string;
  bug_ids: string[];
  include_history?: boolean;
  include_excerpts?: boolean;
  include_notes?: boolean;
  check_files?: boolean;
  max_chars?: number;
  max_bytes?: number;
}) {
  if (args.bug_ids.length === 1 && args.max_bytes === undefined) {
    // The legacy character budget always permits one full report.
    return { bugs: [getBug(db, {
      ledger_id: args.ledger_id,
      bug_id: args.bug_ids[0],
      include_history: args.include_history,
      include_excerpts: args.include_excerpts,
      include_notes: args.include_notes,
      check_files: args.check_files,
    })], omitted: [] };
  }
  return getBugsBatch(db, args);
}
