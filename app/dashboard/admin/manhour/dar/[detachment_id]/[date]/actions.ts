// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { gateDarAdmin } from '@/lib/reports/filing-gates';
import { recordFilingBestEffort, darRef, type RecordFilingDecision } from '@/lib/ai-grammar/record-filing';
import { createClient } from '@/lib/supabase/server';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { lookupEmployeeName, lookupDetachmentName } from '@/lib/notifications/facts-lookup';
import { notifyAdmins } from '@/lib/notifications/admin-notify';
import { factsToPayload } from '@/lib/notifications/facts';
import { coverageSnapshot } from '@/lib/notifications/coverage-snapshot';
import {
  performDarSubmit,
  buildRows,
  resolveEmployeeId,
  type DarRowInput,
  type HandoverInput,
  buildDarGrammarSaved,
  type DarSubmitInput,
} from '@/lib/dar/submit-core';
import { canonicalIsoTimestamp, endsBeforeStart, exceedsStorableHours, normalizeShiftTimesForSave } from '@/lib/dar/pht-time';
import { loadSchedulePlan, isFromSchedule } from '@/lib/dar/schedule-plan';
import { darWriteErrorMessage, withDeadlockRetry } from '@/lib/dar/db-error';
import {
  isDarClaimRefusal, loadExistingGuardClaims, loadGuardNames, loadPayrollClaimingCodes,
} from '@/lib/dar/duplicate-guard';
import { claimRefusalMessage, claimRefusalMessageFromDb, notifyMoveRefusedClosedPeriod, type ClaimAttempt } from '@/lib/dar/claim-clash-record';
import { claimsPayrollRow } from '@/lib/dar/status-codes';
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin';
import { buildReliefCoveragePayload } from '@/lib/movements/file-movement';
import { loadReportClosedHolds } from '@/lib/dar/closed-cell-holds';
import type { HeldGuard } from '@/lib/dar/closed-hold-text';

type SaveInput = DarSubmitInput;
type Result = { ok?: true; error?: string; handoverFailed?: true; held?: HeldGuard[] };

export async function saveDARDraft(input: SaveInput): Promise<Result> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
    // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
    // classification is read-only here. Key is 'manhour' — every caller of this
    // file sits under /dashboard/admin/manhour/dar/[detachment_id]/[date].
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: { user } } = await (supabase as any).auth.getUser();
    if (!user) return { error: 'Not authenticated' };

    // `buildRows(..., 'draft')` stamps draft_or_submitted='draft' and clears
    // signed_at / signed_by on every row it writes, so on an already-signed DAR
    // this button silently un-submits the report AND erases the signature. It
    // is now also destructive downstream: since 20260911180000 the trigger
    // reconciles a guard the DAR stops asserting, so demoting a signed row to
    // draft REMOVES its dtr_entries row. One mis-click would drop a day of
    // payroll for the whole detachment. Amending a signed DAR goes through
    // amendDAR, which is what its per-cell controls already call.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count: signedCount } = await (supabase as any).from('dar_entries')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', input.detachmentId)
      .eq('work_date', input.workDate)
      .neq('draft_or_submitted', 'draft');
    if ((signedCount ?? 0) > 0) {
      return { error: 'This DAR has already been submitted. Use the per-cell amend controls to change it — saving a draft over it would unsign the report.' };
    }

    // §5.9 — a draft cannot reach dtr_entries, but leaving the column false on
    // one makes it mean "false, or nobody checked". One extra read on an admin
    // desktop action buys the column a single meaning everywhere.
    const schedule = await loadSchedulePlan(supabase, input.detachmentId);
    const rows = buildRows(input, 'draft', null, new Map(), false, new Date().toISOString(), schedule);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('dar_entries').upsert(rows, {
      onConflict: 'detachment_id,work_date,post_id,shift',
    });
    if (error) return { error: darWriteErrorMessage(error, 'saveDARDraft') };

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.create,
      resourceType: 'dar_entries',
      resourceId: `${input.detachmentId}:${input.workDate}`,
      metadata: { mode: 'draft', row_count: rows.length },
    }).catch(() => {});

    // No revalidatePath: every caller runs the safe refresh on success (one render per click).
    return { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to save draft' };
  }
}

/**
 * Submits a full DAR for one (detachment, date). Upserts every row in
 * `input.rows` keyed by (detachment, date, post, shift); the
 * upsert_dtr_from_dar trigger propagates each row to dtr_entries.
 *
 * Concurrency: last-writer-wins on overlapping (detachment, date, post, shift)
 * keys. Two admins submitting the same date simultaneously is rare in practice
 * (the UI funnels to one operator per detachment) and the trigger runs per-row
 * so dtr_entries stays consistent — but the per-row `unmanned_reason` /
 * `notes` could be overwritten. If we ever see real conflicts here, switch
 * to optimistic locking via the row-level `updated_at` (same pattern as
 * amendDAR).
 */
export async function submitDAR(
  input: SaveInput,
  // Filing-time AI grammar provenance (spec §17.5.3). Optional: absent ⇒ no
  // extra DB work and no recorder call. Validated by recordFilingBestEffort.
  grammar?: { token: string; decisions: RecordFilingDecision[] },
): Promise<Result> {
  try {
    // requireAdmin + requireSectionEdit('manhour'), the same pairing every sibling
    // uses, now shared with checkFilingGrammar's 'dar-admin' surface.
    const gate = await gateDarAdmin(input.detachmentId, input.workDate);
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: { user } } = await (supabase as any).auth.getUser();
    if (!user) return { error: 'Not authenticated' };
    const signerEmployeeId = await resolveEmployeeId(supabase, user.id);

    const res = await performDarSubmit({
      supabase,
      input,
      signerEmployeeId,
      auditMetadata: { via: 'admin_form' },
      attemptedBy: user.id,
      isAdmin: true,
    });
    if (!res.ok) return { error: res.error };

    // A failed handover write means the stored notes differ from the submitted ones: recording the submitted wording
    // as filed would lie, so the recorder is skipped (the report itself is saved).
    if (grammar && !res.handoverFailed) {
      // A blank handover entry is skipped by the write (the old note stays), so
      // the recorder needs what is actually stored for those shifts. Only read
      // when grammar is present AND at least one entry is blank. A returned
      // .error or a throw skips the recorder (never the save, which already
      // succeeded): recording a null over a still-stored older note would lie.
      const currentHandoverNotes: Partial<Record<'DS' | 'NS', string | null>> = {};
      let handoverReadOk = true;
      if (input.handover.some((h) => !h.notes || h.notes.trim().length === 0)) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { data: hRows, error: hErr } = await (supabase as any)
            .from('dar_handover_notes')
            .select('shift, notes')
            .eq('detachment_id', input.detachmentId)
            .eq('work_date', input.workDate);
          if (hErr) {
            handoverReadOk = false;
            console.error('ai-grammar: DAR admin handover read-back failed — skipping filing recorder', hErr);
          } else {
            for (const row of (hRows ?? []) as Array<{ shift: 'DS' | 'NS'; notes: string | null }>) {
              currentHandoverNotes[row.shift] = row.notes;
            }
          }
        } catch (readBackErr) {
          handoverReadOk = false;
          console.error('ai-grammar: DAR admin handover read-back threw — skipping filing recorder', readBackErr);
        }
      }
      if (handoverReadOk) {
        await recordFilingBestEffort({
          kind: 'dar', surface: 'dar-admin', actor: user.id, token: grammar.token,
          target: { reportRef: darRef(input.detachmentId, input.workDate) },
          saved: buildDarGrammarSaved(input.rows, input.handover, res.rows, currentHandoverNotes),
          decisions: grammar.decisions,
        });
      }
    }

    // No revalidatePath: every caller runs the safe refresh on success (one render per click).
    // The report is filed; only its handover notes did not save (the form says so).
    return { ok: true, ...(res.handoverFailed ? { handoverFailed: true as const } : {}), ...(res.held ? { held: res.held } : {}) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to submit DAR' };
  }
}

export async function amendDAR(
  input: {
    darEntryId: string;
    field: string;
    newValue: unknown;
    reason: string;
    expectedUpdatedAt: string;       // optimistic lock
  },
  // Filing-time AI grammar provenance (spec §17.5.3). Optional: absent ⇒ no
  // recorder call. Validated by recordFilingBestEffort.
  grammar?: { token: string; decisions: RecordFilingDecision[] },
): Promise<Result> {
  try {
    // See saveDARDraft for why this pairing and this section key.
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: { user } } = await (supabase as any).auth.getUser();
    if (!user) return { error: 'Not authenticated' };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: row, error: readErr } = await (supabase as any).from('dar_entries')
      .select('id, detachment_id, work_date, post_id, shift, guard_id, status_code, time_in, time_out, updated_at, draft_or_submitted')
      .eq('id', input.darEntryId).maybeSingle();
    if (readErr || !row) return { error: readErr?.message ?? 'DAR entry not found' };

    if (row.updated_at !== input.expectedUpdatedAt) {
      return { error: 'Someone edited this entry while you were reviewing. Refresh and try again.' };
    }
    if (row.draft_or_submitted === 'draft') {
      return { error: 'Cannot amend a draft. Submit first.' };
    }

    // This action writes ONE field onto an already-signed row, so it reaches
    // dtr_entries through upsert_dtr_from_dar on the next statement. It is the
    // third and last path that can put a guard on a non-draft row, and until
    // now the only one with no integrity check at all — the same two rules the
    // supervisor paths apply (lib/dar/submit-core.ts, lib/dar/save-entry.ts)
    // therefore apply here.
    const nextGuardId = input.field === 'guard_id'
      ? (input.newValue as string | null)
      : (row.guard_id as string | null);
    const nextTimeIn = input.field === 'time_in' ? (input.newValue as string | null) : (row.time_in as string | null);
    const nextTimeOut = input.field === 'time_out' ? (input.newValue as string | null) : (row.time_out as string | null);

    if (exceedsStorableHours(nextTimeIn, nextTimeOut)) {
      return { error: 'The time in or time out is not a valid date and time, or the time out is more than 999 hours after the time in, which the timesheet cannot hold. Check the dates.' };
    }
    if (endsBeforeStart(nextTimeIn, nextTimeOut)) {
      return { error: 'The time out is at or before the time in. For a night shift the time out is the NEXT day — check the date on the time out.' };
    }

    // §5.3 — dtr_entries is UNIQUE(guard_id, work_date); a guard already signed
    // for elsewhere on this date would be overwritten, not added.
    // A BORROWED row claims nothing (20260911200000), so neither this row nor
    // an existing BORROWED row elsewhere is a clash. `status_code` is the row's
    // own unless this very patch is changing it.
    const nextStatusCode = input.field === 'status_code'
      ? String(input.newValue ?? '')
      : String(row.status_code ?? '');
    // The line a refused amendment is recorded with, if the office has to sort it out (stored as passed).
    const sameCell = (k: { detachmentId: string; postId: string; shift: string }) =>
      k.detachmentId === row.detachment_id && k.postId === row.post_id && k.shift === row.shift;
    const claimAttempt: ClaimAttempt[] = nextGuardId
      ? [{
          guardId: nextGuardId, detachmentId: row.detachment_id as string, postId: row.post_id as string, shift: row.shift as string,
          statusCode: nextStatusCode,
          timeIn: nextTimeIn ? (canonicalIsoTimestamp(nextTimeIn) ?? nextTimeIn) : null,
          timeOut: nextTimeOut ? (canonicalIsoTimestamp(nextTimeOut) ?? nextTimeOut) : null,
        }]
      : [];
    if (input.field === 'guard_id' && nextGuardId && claimsPayrollRow(nextStatusCode)) {
      const probe = hasAdminClient() ? createAdminClient() : supabase;
      const claims = await loadExistingGuardClaims(probe, {
        workDate: row.work_date as string,
        guardIds: [nextGuardId],
        payrollCodes: await loadPayrollClaimingCodes(probe),
        detachmentId: row.detachment_id as string,
        ignore: sameCell,
      });
      if (claims.length > 0) {
        const nameOf = await loadGuardNames(probe, [nextGuardId]);
        return {
          error: await claimRefusalMessage({
            adminClient: hasAdminClient() ? probe : null, workDate: row.work_date as string, claims,
            attempts: claimAttempt, attemptedBy: user.id, via: 'admin_amend', nameOf,
          }),
        };
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const patch: any = { [input.field]: input.newValue, draft_or_submitted: 'amended' };
    // A time is stored as the canonical instant the span check above read (a non-ISO string was refused there).
    if ((input.field === 'time_in' || input.field === 'time_out') && typeof input.newValue === 'string') {
      patch[input.field] = canonicalIsoTimestamp(input.newValue) ?? input.newValue;
    }

    // §5.9 — an amended time is a new claim about this row's evidence, so the
    // schedule flag has to be re-derived rather than left as it was. Leaving it
    // stale is the worse failure of the two: a corrected, observed time would
    // keep asserting that it came off the duty window.
    if (input.field === 'time_in' || input.field === 'time_out') {
      const plan = await loadSchedulePlan(supabase, row.detachment_id as string, [row.post_id as string]);
      const t = normalizeShiftTimesForSave(nextTimeIn, nextTimeOut, row.work_date as string);
      patch.time_from_schedule = isFromSchedule(plan, {
        postId: row.post_id as string,
        shift: row.shift as 'DS' | 'NS',
        timeIn: t.timeIn,
        timeOut: t.timeOut,
        workDate: row.work_date as string,
      });
    }
    // A deadlock (opposite-order guard-day locks against another save) is retried once; the loser rolled back whole.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: updErr } = await withDeadlockRetry(async () => await (supabase as any).from('dar_entries')
      .update(patch)
      .eq('id', input.darEntryId)
      .eq('updated_at', input.expectedUpdatedAt)        // optimistic lock
      .select('id').single(), 'dar-save-edit');
    // The database's own refusal: another site already counts this guard for the day (a race the check above could not see).
    if (updErr && isDarClaimRefusal(updErr) && claimAttempt.length > 0) {
      return {
        error: await claimRefusalMessageFromDb({
          adminClient: hasAdminClient() ? createAdminClient() : null, workDate: row.work_date as string,
          attempts: claimAttempt, attemptedBy: user.id, via: 'admin_amend', ignore: sameCell,
        }),
      };
    }
    // Invariant #7 — the raw message used to be handed straight to the admin.
    if (updErr) {
      // The move was refused for a closed payroll period nobody has allowed yet: the admins get one generic bell per decision.
      await notifyMoveRefusedClosedPeriod(hasAdminClient() ? createAdminClient() : null, updErr);
      return { error: darWriteErrorMessage(updErr, 'amendDAR', { isAdmin: true }) };
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.amend,
      resourceType: 'dar_entries',
      resourceId: input.darEntryId,
      metadata: { field: input.field, reason: input.reason },
    }).catch(() => {});

    // Best-effort, never throws, never changes the return. Reached only after
    // the optimistic-lock UPDATE returned its row (updErr above covers a
    // zero-row match); `saved` is the value that UPDATE wrote (patch), keyed
    // by the row the DB read returned, never client-supplied ids.
    if (grammar && (input.field === 'notes' || input.field === 'unmanned_reason')) {
      const grammarField = input.field === 'notes' ? 'entry_notes' : 'unmanned_reason';
      const written = patch[input.field];
      await recordFilingBestEffort({
        kind: 'dar', surface: 'dar-admin', actor: user.id, token: grammar.token,
        target: { reportRef: darRef(row.detachment_id as string, row.work_date as string) },
        saved: { [`${grammarField}:${row.post_id}:${row.shift}`]: typeof written === 'string' ? written : null },
        decisions: grammar.decisions,
      });
    }

    revalidatePath(`/dashboard/admin/manhour/dar/${row.detachment_id}/${row.work_date}`);
    // The amended line may have just been held for the office (closed payroll at another site); a failed lookup shows nothing.
    const held = await loadReportClosedHolds(row.detachment_id as string, row.work_date as string, [input.darEntryId]);
    return held.length > 0 ? { ok: true, held } : { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Amend failed' };
  }
}

const RELIEF_GUARD_NO_STORE_MESSAGE =
  "This guard has no store on record, so relief can't be recorded. Assign the guard to a store first (Deployment), then record the relief.";

const RELIEF_HOME_LOOKUP_FAILED_MESSAGE = "Couldn't look up the guard's store. Please try again.";
const RELIEF_HOME_PICK_AGAIN_MESSAGE = "Couldn't look up the guard's store. Pick the guard again.";   // the picker lookup: saving again would not retry it

// The guard's HOME store, read under the caller's session. While the guard has an open on_duty_borrowed loan (review_status 'borrowed', not returned) employees.detachment_id is the store
// being covered, so the home is that loan's own detachment_id; otherwise it is the employee's store. gm_file_relief_coverage compares this with the loan it finds (a retry answers
// already_recorded, a second entry at the same store records its coverage row), so the action and the dialog must both send this value, never the current store (R2-B1, R2-F1).
// A failed read is not "no loan" / "no guard": it answers lookupFailed so both callers return the retryable text (a swallowed loan error would send the covered store as the home and answer other_open_loan, R3-B1).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readReliefGuardHome(supabase: any, guardId: string): Promise<{ lookupFailed: true } | { found: false } | { found: true; detachmentId: string | null }> {
  const { data: guardRow, error: guardErr } = await supabase.from('employees').select('detachment_id').eq('id', guardId).maybeSingle();
  if (guardErr) return { lookupFailed: true };
  if (!guardRow) return { found: false };
  const { data: loan, error: loanErr } = await supabase.from('guard_movement_reports').select('detachment_id')
    .eq('guard_id', guardId).eq('movement_type', 'on_duty_borrowed').eq('review_status', 'borrowed').is('returned_at', null)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (loanErr) return { lookupFailed: true };
  return { found: true, detachmentId: loan?.detachment_id ?? guardRow.detachment_id ?? null };
}

/** The store the Record relief dialog shows as the guard's source: the same value recordReliefCoverage sends. */
export async function getReliefGuardHome(guardId: string): Promise<{ id: string | null; name: string | null } | { error: string }> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    const home = await readReliefGuardHome(supabase, guardId);
    if ('lookupFailed' in home) return { error: RELIEF_HOME_PICK_AGAIN_MESSAGE };
    if (!home.found) return { error: 'Relief guard not found' };
    return { id: home.detachmentId, name: home.detachmentId ? (await lookupDetachmentName(home.detachmentId)) ?? null : null };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: RELIEF_HOME_PICK_AGAIN_MESSAGE };
  }
}

export async function recordReliefCoverage(input: {
  darEntryId: string;
  reliefGuardId: string;
  sourcePostId: string | null;
  reliefDispatchedAt: string | null;
  reliefExpectedAt: string | null;
  reliefArrivedAt: string;
  reliefDepartedAt: string | null;
  notes: string | null;
}): Promise<Result & { alreadyRecorded?: true }> {
  try {
    // See saveDARDraft for why this pairing and this section key.
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: { user } } = await (supabase as any).auth.getUser();
    if (!user) return { error: 'Not authenticated' };

    // Read the DAR entry to know which detachment/post is being relieved.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: dar } = await (supabase as any).from('dar_entries')
      .select('id, detachment_id, work_date, post_id, shift').eq('id', input.darEntryId).single();
    if (!dar) return { error: 'DAR entry not found' };

    // The source store is the relief guard's HOME, read here under the caller's session, never taken from the client (gm_file_relief_coverage refuses any other source, #2900 PR 5).
    const home = await readReliefGuardHome(supabase, input.reliefGuardId);
    if ('lookupFailed' in home) return { error: RELIEF_HOME_LOOKUP_FAILED_MESSAGE };
    if (!home.found) return { error: 'Relief guard not found' };
    const sourceDetachmentId: string | null = home.detachmentId;
    if (!sourceDetachmentId) return { error: RELIEF_GUARD_NO_STORE_MESSAGE };

    // 1. File the on_duty_borrowed movement AND its dar_relief_coverage row in ONE all-or-nothing rpc (gm_file_relief_coverage, via
    //    submitMovement): there is no half-done state to compensate for, so no status snapshot, no second insert, no rollback here.
    const { submitMovement } = await import('@/lib/movements/submit');
    // parseMovementPayload (lib/movements/payload.ts) reads camelCase form fields,
    // so the keys here are camelCase even though the resulting payload is snake_case.
    const fd = new FormData();
    fd.set('guardId', input.reliefGuardId);
    fd.set('detachmentId', sourceDetachmentId);             // guard's home detachment
    fd.set('borrowedToDetachmentId', dar.detachment_id);          // the relieved detachment
    fd.set('movementType', 'on_duty_borrowed');
    fd.set('effectiveDate', dar.work_date);
    fd.set('expectedReturn', dar.work_date);
    fd.set('shift', dar.shift);
    fd.set('notes', input.notes ?? '');
    const mv = await submitMovement(fd, {
      audience: 'admin',
      revalidate: false,
      // gatedBy: this action gated on 'manhour' above, so submitMovement's inner gate follows it (not 'deployment').
      gatedBy: 'manhour',
      reliefCoverage: buildReliefCoveragePayload({
        darEntryId: input.darEntryId,
        reliefGuardId: input.reliefGuardId,
        sourceDetachmentId: sourceDetachmentId,
        sourcePostId: input.sourcePostId,
        reliefDispatchedAt: input.reliefDispatchedAt,
        reliefExpectedAt: input.reliefExpectedAt,
        reliefArrivedAt: input.reliefArrivedAt,
        reliefDepartedAt: input.reliefDepartedAt,
        notes: input.notes,
      }),
    });
    // The failure may be the movement or the coverage row, so no "Movement create failed" prefix; the text is already the fixed one.
    if (!mv.ok) return { error: mv.error };
    // A live, same-home earlier filing already holds this relief: the earlier attempt sent the notification and the audit event.
    // The dialog says so ("already recorded") instead of closing as if it had just saved.
    if (mv.alreadyRecorded) return { ok: true, alreadyRecorded: true };

    // 2. Fire a "relief recorded" notification at medium priority.
    const relName = await lookupEmployeeName(input.reliefGuardId);
    const relHome = await lookupDetachmentName(sourceDetachmentId);
    const relDet = await lookupDetachmentName(dar.detachment_id);
    const relCov = await coverageSnapshot(dar.detachment_id, dar.work_date);
    await notifyAdmins({
      allFailed: 'queue',
      type: 'dar.relief_recorded',
      priority: 'medium',
      detachmentId: dar.detachment_id,
      resourceType: 'dar_entries',
      resourceId: dar.id,
      title: `Relief recorded for ${dar.work_date} (${dar.shift})`,
      body: `Relief guard arrived for post ${dar.post_id}.`,
      payload: { ...factsToPayload({ detachmentId: dar.detachment_id, detachmentName: relDet, relieverName: relName, relieverHomeDetachment: relHome, coverage: relCov ?? undefined }) },
    });

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.relief_record,
      resourceType: 'dar_relief_coverage',
      resourceId: input.darEntryId,
      metadata: { source_detachment: sourceDetachmentId, movement_id: mv.id },
    }).catch(() => {});

    // No revalidatePath: every caller runs the safe refresh on success (one render per click).
    return { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: 'Relief record failed' };
  }
}

export async function requestIdofReview(input: { detachmentId: string; workDate: string }): Promise<Result> {
  try {
    // See saveDARDraft for why this pairing and this section key.
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const rvDet = await lookupDetachmentName(input.detachmentId);
    const rvCov = await coverageSnapshot(input.detachmentId, input.workDate);
    await notifyAdmins({
      allFailed: 'queue',
      type: 'dar.idof_review_requested',
      priority: 'critical',
      detachmentId: input.detachmentId,
      resourceType: 'detachments',
      resourceId: input.detachmentId,
      title: `IDOF review requested · DAR ${input.workDate}`,
      body: `An admin requested IDOF review for this detachment on ${input.workDate}.`,
      payload: {
        work_date: input.workDate,
        idof_url: `/dashboard/admin/clients/detachments/${input.detachmentId}?tab=manhours`,
        dar_url: `/dashboard/admin/manhour/dar/${input.detachmentId}/${input.workDate}`,
        ...factsToPayload({ detachmentId: input.detachmentId, detachmentName: rvDet, coverage: rvCov ?? undefined }),
      },
    });
    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.idof_review_requested,
      resourceType: 'detachments',
      resourceId: input.detachmentId,
      metadata: { work_date: input.workDate },
    }).catch(() => {});
    return { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to send review request' };
  }
}
