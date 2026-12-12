// app/dashboard/admin/human-resources/experience/backfill/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'
import { validateStintDates, validateExitStartDate } from '@/lib/experience/backfill'
import { DATABLE_EXIT_REASONS, TERMINAL_EXIT_REASONS } from '@/lib/experience/constants'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/uuid'
import { loadBackfillWorklist, type BackfillRow } from './data'
import type { ImportCsvRow } from '@/lib/experience/import-csv'
import type { BackfillKind } from './data'

const MAX_NOTE_LEN = 500

/** Admin-only gate + rate limit — same shape as gateAwardWrite (awards/actions.ts). */
async function gateBackfillWrite(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const gateRes = await requireAdminSectionEdit('human-resources', 'edit employment episodes')
  if (!gateRes.ok) return gateRes
  const rl = await rateGate('default_server_action', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'employee_employment_episodes',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: gateRes.access.userId }
}

function normalizeNote(note: string | undefined): { ok: true; value: string | null } | { ok: false; error: string } {
  if (note == null) return { ok: true, value: null }
  const trimmed = note.trim()
  if (trimmed.length > MAX_NOTE_LEN) return { ok: false, error: `Note must be ${MAX_NOTE_LEN} characters or fewer` }
  return { ok: true, value: trimmed === '' ? null : trimmed }
}

type MarkerRow = {
  id: string
  employee_id: string
  source: string
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  notes: string | null
}

/**
 * Which worklist kind an episode currently qualifies as, or null when it is
 * neither (already dated, or not a shape this worklist owns). Single source of
 * truth so the date/skip paths can never disagree about what is actionable —
 * mirrors the `kind` split in data.ts.
 */
function classifyEpisode(row: MarkerRow): BackfillKind | null {
  if (row.source === 'legacy_array' && row.start_date === null && row.end_date === null) {
    return 'prior_stint'
  }
  if (
    row.start_date === null
    && row.exit_reason != null
    // DATABLE, not TERMINAL: a back-out has no start date to find — the guard
    // never reported for duty — so those episodes are not worklist material
    // and the write below must refuse them too (data.ts mirrors this).
    && (DATABLE_EXIT_REASONS as string[]).includes(row.exit_reason)
  ) {
    return 'undated_exit'
  }
  return null
}

/** Fetch + shape-check the target row. */
async function fetchEpisode(
  supabase: Awaited<ReturnType<typeof createClient>>,
  episodeId: string,
): Promise<MarkerRow | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('employee_employment_episodes')
    .select('id, employee_id, source, start_date, end_date, exit_reason, notes')
    .eq('id', episodeId)
    .maybeSingle()
  if (error) {
    console.error('[backfill] episode read failed', error)
    return null
  }
  return (data as MarkerRow) ?? null
}

/** Date a dateless prior-code marker from the guard's 201 file (spec §1.5,
 *  Option A): set both dates and flip source legacy_array -> backfill_201 in
 *  one guarded UPDATE. The guard-code ledger survives (exit_reason stays
 *  'unknown_legacy', which is all the sync trigger + reseed check look at). */
export async function datePriorStint(
  episodeId: string,
  input: { start: string; end: string; note?: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const noteRes = normalizeNote(input?.note)
  if (!noteRes.ok) return noteRes

  const supabase = await createClient()
  const row = await fetchEpisode(supabase, episodeId)
  if (!row) return { ok: false, error: 'Episode not found' }
  if (row.source !== 'legacy_array' || row.start_date !== null || row.end_date !== null) {
    return { ok: false, error: 'Only undated prior-code markers can be dated here' }
  }

  // Current open-stint start for the "prior stint precedes current" rule.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: openEp } = await (supabase as any)
    .from('employee_employment_episodes')
    .select('start_date')
    .eq('employee_id', row.employee_id)
    .is('exit_reason', null)
    .order('start_date', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle()

  // Fall back to employees.start_date when the open episode is null-start
  // (148 xls_import open episodes deliberately carry no start): the employee
  // record's start_date IS the current-stint start under rehire-restart
  // semantics, so the precedence rule still has teeth.
  let currentStintStart = (openEp?.start_date as string | null) ?? null
  if (!currentStintStart) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: emp } = await (supabase as any)
      .from('employees')
      .select('start_date')
      .eq('id', row.employee_id)
      .maybeSingle()
    currentStintStart = (emp?.start_date as string | null) ?? null
  }

  const valid = validateStintDates({
    start: input.start,
    end: input.end,
    today: todayPHT(),
    currentStintStart,
  })
  if (!valid.ok) return valid

  // Guarded UPDATE: the filters re-assert the shape so a concurrent edit
  // (or double-submit) can't re-date an already-dated row. 0-row check = no
  // fake success.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updated, error } = await (supabase as any)
    .from('employee_employment_episodes')
    .update({
      start_date: input.start,
      end_date: input.end,
      source: 'backfill_201',
      ...(noteRes.value ? { notes: noteRes.value } : {}),
    })
    .eq('id', episodeId)
    .eq('source', 'legacy_array')
    .is('start_date', null)
    .is('end_date', null)
    .select('id')
  if (error) {
    console.error('[backfill] datePriorStint failed', error)
    return { ok: false, error: 'Could not save the dates. Please try again.' }
  }
  if ((updated ?? []).length === 0) return { ok: false, error: 'Row changed — refresh and retry' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_backfill_date,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: { employee_id: row.employee_id, start: input.start, end: input.end },
  })
  // A dated marker may have been skipped earlier — clear the skip so tabs stay consistent.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: skipCleanupError } = await (supabase as any)
    .from('prior_stint_backfill_skips')
    .delete()
    .eq('episode_id', episodeId)
  if (skipCleanupError) console.error('[backfill] stale-skip cleanup failed', skipCleanupError)
  return { ok: true }
}

/** Reverse datePriorStint: re-NULL the dates, restore source='legacy_array'. */
export async function undoDatePriorStint(
  episodeId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const supabase = await createClient()
  const row = await fetchEpisode(supabase, episodeId)
  if (!row) return { ok: false, error: 'Episode not found' }
  if (row.source !== 'backfill_201') {
    return { ok: false, error: 'Only rows dated via this worklist can be undone here' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updated, error } = await (supabase as any)
    .from('employee_employment_episodes')
    // exit_reason back to the marker placeholder too: the manual date path
    // never changes the reason (markers are all unknown_legacy), so any
    // backfill_201 row with a different reason got it from the bulk import —
    // restoring unconditionally is faithful for both paths.
    .update({ start_date: null, end_date: null, source: 'legacy_array', exit_reason: 'unknown_legacy' })
    .eq('id', episodeId)
    .eq('source', 'backfill_201')
    .select('id')
  if (error) {
    console.error('[backfill] undo failed', error)
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  if ((updated ?? []).length === 0) return { ok: false, error: 'Row changed — refresh and retry' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_backfill_undo,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: { employee_id: row.employee_id, cleared: { start: row.start_date, end: row.end_date } },
  })
  return { ok: true }
}

/**
 * Date the START of a terminal episode that already has an exit date — the
 * "undated exit" half of the worklist. Recovers the guard's tenure-at-exit so
 * the Experience page's exit-timing median stops having to withhold them.
 *
 * Deliberately does NOT touch `source` (unlike datePriorStint's flip to
 * `backfill_201`): 31 of these episodes are recognised as bulk-close
 * placeholders by their `end_date` + `source='xls_import'` pair, and changing
 * the source would resurface them as real exits on a single fake day. The
 * `exit_start_backfills` ledger records provenance instead.
 */
export async function dateUndatedExitStart(
  episodeId: string,
  input: { start: string; note?: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const noteRes = normalizeNote(input?.note)
  if (!noteRes.ok) return noteRes

  const supabase = await createClient()
  const row = await fetchEpisode(supabase, episodeId)
  if (!row) return { ok: false, error: 'Episode not found' }
  if (classifyEpisode(row) !== 'undated_exit') {
    return { ok: false, error: 'Only terminal episodes missing their start date can be dated here' }
  }

  const valid = validateExitStartDate({ start: input.start, exitDate: row.end_date, today: todayPHT() })
  if (!valid.ok) return valid

  // Provenance FIRST, then the episode. The opposite order cannot be made
  // idempotent: if the episode is dated and the ledger write then fails, a retry
  // re-enters with start_date already set, classifyEpisode returns null, and the
  // action refuses — stranding the row with no way to finish from the UI.
  // Ledger-first is safe because a ledger row whose episode is still undated is
  // INVISIBLE (the Dated tab skips rows with a null episode start_date), so a
  // failed episode update leaves nothing user-facing behind, and a retry simply
  // re-upserts the same ledger row and applies the date.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: ledgerErr } = await (supabase as any)
    .from('exit_start_backfills')
    .upsert(
      { episode_id: episodeId, start_date: input.start, note: noteRes.value, dated_by: gate.userId },
      { onConflict: 'episode_id' },
    )
  if (ledgerErr) {
    console.error('[backfill] exit-start ledger write failed', ledgerErr)
    return { ok: false, error: 'Could not save the start date. Please try again.' }
  }

  // Guarded UPDATE: re-asserts "still undated, still terminal" so a concurrent
  // edit or double-submit can't overwrite a start date someone else just set.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updated, error } = await (supabase as any)
    .from('employee_employment_episodes')
    .update({
      start_date: input.start,
      ...(noteRes.value ? { notes: noteRes.value } : {}),
    })
    .eq('id', episodeId)
    .is('start_date', null)
    .in('exit_reason', DATABLE_EXIT_REASONS as string[])
    .select('id')
  if (error) {
    console.error('[backfill] dateUndatedExitStart failed', error)
    return { ok: false, error: 'Could not save the start date. Please try again.' }
  }
  if ((updated ?? []).length === 0) return { ok: false, error: 'Row changed — refresh and retry' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_exit_start_date,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: { employee_id: row.employee_id, start: input.start, exit_date: row.end_date },
  })
  // A row may have been skipped earlier — clear the skip so tabs stay consistent.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: skipCleanupError } = await (supabase as any)
    .from('prior_stint_backfill_skips')
    .delete()
    .eq('episode_id', episodeId)
  if (skipCleanupError) console.error('[backfill] stale-skip cleanup failed', skipCleanupError)
  return { ok: true }
}

/** Reverse dateUndatedExitStart: re-NULL the start and drop the ledger row. */
export async function undoDateUndatedExitStart(
  episodeId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const supabase = await createClient()
  const row = await fetchEpisode(supabase, episodeId)
  if (!row) return { ok: false, error: 'Episode not found' }

  // Only undo what this worklist wrote. Without the ledger check, Undo would
  // happily blank the start date of an episode that arrived dated from the
  // import — destroying real data rather than reverting our own edit.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: ledger, error: ledgerReadErr } = await (supabase as any)
    .from('exit_start_backfills')
    .select('episode_id, start_date')
    .eq('episode_id', episodeId)
    .maybeSingle()
  if (ledgerReadErr) {
    console.error('[backfill] exit-start ledger read failed', ledgerReadErr)
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  if (!ledger) return { ok: false, error: 'Only start dates entered here can be undone' }

  // Already cleared (a previous attempt whose ledger delete failed): skip
  // straight to dropping the ledger row so the retry can finish. Without this
  // the guarded UPDATE below matches 0 rows and the action refuses forever.
  if (row.start_date === null) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: delErr } = await (supabase as any)
      .from('exit_start_backfills')
      .delete()
      .eq('episode_id', episodeId)
    if (delErr) {
      console.error('[backfill] exit-start ledger delete failed', delErr)
      return { ok: false, error: 'Could not undo. Please try again.' }
    }
    return { ok: true }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updated, error } = await (supabase as any)
    .from('employee_employment_episodes')
    .update({ start_date: null })
    .eq('id', episodeId)
    // Refuse if the date has since been changed by someone else — theirs is a
    // deliberate correction, not ours to discard.
    .eq('start_date', ledger.start_date)
    // Refuse if the episode is no longer terminal. Blanking the start of a LIVE
    // stint would leave the guard with no hire date and diverge from
    // employees.start_date (the #751 class of bug).
    .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
    .select('id')
  if (error) {
    console.error('[backfill] undoDateUndatedExitStart failed', error)
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  if ((updated ?? []).length === 0) {
    return { ok: false, error: 'The start date changed since it was entered — refresh and retry' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: ledgerDelErr } = await (supabase as any)
    .from('exit_start_backfills')
    .delete()
    .eq('episode_id', episodeId)

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_exit_start_undo,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: {
      employee_id: row.employee_id,
      cleared: { start: ledger.start_date },
      ledger_cleared: !ledgerDelErr,
    },
  })

  // The episode IS undated again, but a surviving ledger row is stale state —
  // reporting a clean success would hide it. Retry is idempotent: the
  // already-cleared branch above takes over and just drops the ledger row.
  if (ledgerDelErr) {
    console.error('[backfill] exit-start ledger delete failed', ledgerDelErr)
    return {
      ok: false,
      error: 'Start date cleared, but the Dated-tab record could not be removed — retry to finish.',
    }
  }
  return { ok: true }
}

/** "201 checked, no usable dates" — parks the row on the Skipped tab. Serves
 *  both kinds: an undated prior-stint marker and an undated terminal exit. */
export async function skipPriorStint(
  episodeId: string,
  note?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const noteRes = normalizeNote(note)
  if (!noteRes.ok) return noteRes

  const supabase = await createClient()
  const row = await fetchEpisode(supabase, episodeId)
  if (!row) return { ok: false, error: 'Episode not found' }
  if (classifyEpisode(row) === null) {
    return { ok: false, error: 'Only rows still missing a date can be skipped' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('prior_stint_backfill_skips')
    .upsert({ episode_id: episodeId, note: noteRes.value, skipped_by: gate.userId }, { onConflict: 'episode_id' })
  if (error) {
    console.error('[backfill] skip failed', error)
    return { ok: false, error: 'Could not save the skip. Please try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_backfill_skip,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: { employee_id: row.employee_id, note: noteRes.value },
  })
  return { ok: true }
}

export async function unskipPriorStint(
  episodeId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!isUuid(episodeId)) return { ok: false, error: 'Invalid episode' }

  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('prior_stint_backfill_skips')
    .delete()
    .eq('episode_id', episodeId)
    .select('episode_id')
  if (error) {
    console.error('[backfill] unskip failed', error)
    return { ok: false, error: 'Could not unskip. Please try again.' }
  }
  if ((data ?? []).length === 0) return { ok: false, error: 'Not skipped (already restored?)' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_backfill_unskip,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: {},
  })
  return { ok: true }
}

// ── Bulk prior-employment date import (spec 2026-09-01-guard-employment-history) ──

export type ImportPreviewRow = {
  line: number
  code: string
  start: string
  end: string
  exitReason: string | null
  note: string | null
  verdict: 'ready' | 'not_found' | 'already_dated' | 'rejected'
  /** rejected only */
  message: string | null
  /** ready only — the marker to write (server re-derives on import; informational here). */
  episodeId: string | null
  employeeName: string | null
}

/**
 * Classify parsed CSV rows against the live worklist WITHOUT writing.
 * Reuses loadBackfillWorklist so "which marker does this code target" and
 * "what is the current-employment start bound" can never disagree with the
 * manual per-row editor. Pending AND skipped markers are importable (dating
 * clears a skip, same as datePriorStint); dated ones report already_dated.
 */
export async function previewPriorEmploymentImport(
  rows: ImportCsvRow[],
): Promise<{ ok: true; preview: ImportPreviewRow[] } | { ok: false; error: string }> {
  const gate = await gateBackfillWrite()
  if (!gate.ok) return gate
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, error: 'Nothing to preview' }
  if (rows.length > 1100) return { ok: false, error: 'Too many rows — split the file' }

  const admin = createAdminClient()
  const { rows: worklist } = await loadBackfillWorklist(admin)
  const markers = new Map<string, BackfillRow>()      // undated (pending/skipped)
  const dated = new Set<string>()
  for (const w of worklist) {
    if (w.kind !== 'prior_stint' || !w.priorCode) continue
    if (w.tab === 'dated') dated.add(w.priorCode)
    else markers.set(w.priorCode, w)                  // codes unique on prod (verified)
  }

  const today = todayPHT()
  const preview: ImportPreviewRow[] = rows.map(r => {
    const base = { line: r.line, code: r.code, start: r.start, end: r.end, exitReason: r.exitReason, note: r.note }
    const m = markers.get(r.code)
    if (!m) {
      if (dated.has(r.code)) return { ...base, verdict: 'already_dated' as const, message: null, episodeId: null, employeeName: null }
      return { ...base, verdict: 'not_found' as const, message: null, episodeId: null, employeeName: null }
    }
    // Mirror bulkDatePriorEmployments' write-time checks exactly (same order,
    // same messages) so preview can never predict "ready" for a row the write
    // will reject — backout -> DATABLE_EXIT_REASONS -> normalizeNote -> dates.
    if (r.exitReason === 'backout') {
      return { ...base, verdict: 'rejected' as const, message: 'Back-out cannot be dated', episodeId: null, employeeName: m.name }
    }
    if (r.exitReason && !(DATABLE_EXIT_REASONS as string[]).includes(r.exitReason)) {
      return { ...base, verdict: 'rejected' as const, message: `Invalid exit reason "${r.exitReason}"`, episodeId: null, employeeName: m.name }
    }
    const noteRes = normalizeNote(r.note ?? undefined)
    if (!noteRes.ok) {
      return { ...base, verdict: 'rejected' as const, message: noteRes.error, episodeId: null, employeeName: m.name }
    }
    const valid = validateStintDates({ start: r.start, end: r.end, today, currentStintStart: m.currentStintStart })
    if (!valid.ok) return { ...base, verdict: 'rejected' as const, message: valid.error, episodeId: null, employeeName: m.name }
    return { ...base, verdict: 'ready' as const, message: null, episodeId: m.episodeId, employeeName: m.name }
  })
  return { ok: true, preview }
}

export type ImportResultRow = { code: string; ok: boolean; error: string | null }

/**
 * Import dates for ≤500 undated prior-employment markers in one call.
 * NOT a loop over datePriorStint: that action rate-gates per call — 1,005
 * calls would trip default_server_action mid-import. This gates once
 * (episode_import_batch), re-derives + re-validates every row server-side (the
 * client's preview is untrusted), writes each row with the same guarded-UPDATE
 * shape as datePriorStint (0-row check, no fake success) and audits per row with
 * a shared batchId. Row failures are isolated. It does not revalidate: the
 * importer repaints once after its batch loop (ImportPanel).
 */
export async function bulkDatePriorEmployments(
  rows: ImportCsvRow[],
): Promise<{ ok: true; results: ImportResultRow[] } | { ok: false; error: string }> {
  const gateRes = await requireAdminSectionEdit('human-resources', 'import employment dates')
  if (!gateRes.ok) return gateRes
  const rl = await rateGate('episode_import_batch', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'employee_employment_episodes',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'episode_import_batch').message }
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, error: 'Nothing to import' }
  if (rows.length > 500) return { ok: false, error: 'Import at most 500 rows per batch' }

  // Server-side re-derivation — never trust episodeIds or verdicts from the client.
  const admin = createAdminClient()
  const { rows: worklist } = await loadBackfillWorklist(admin)
  const markers = new Map<string, BackfillRow>()
  for (const w of worklist) {
    if (w.kind === 'prior_stint' && w.priorCode && w.tab !== 'dated') markers.set(w.priorCode, w)
  }

  const supabase = await createClient()
  const today = todayPHT()
  const batchId = crypto.randomUUID()
  const results: ImportResultRow[] = []

  for (const r of rows) {
    const m = markers.get(r.code)
    if (!m) { results.push({ code: r.code, ok: false, error: 'No undated marker for this code' }); continue }
    if (r.exitReason === 'backout') { results.push({ code: r.code, ok: false, error: 'Back-out cannot be dated' }); continue }
    if (r.exitReason && !(DATABLE_EXIT_REASONS as string[]).includes(r.exitReason)) {
      results.push({ code: r.code, ok: false, error: `Invalid exit reason "${r.exitReason}"` }); continue
    }
    const noteRes = normalizeNote(r.note ?? undefined)
    if (!noteRes.ok) { results.push({ code: r.code, ok: false, error: noteRes.error }); continue }
    const valid = validateStintDates({ start: r.start, end: r.end, today, currentStintStart: m.currentStintStart })
    if (!valid.ok) { results.push({ code: r.code, ok: false, error: valid.error }); continue }

    // Same guarded-UPDATE shape as datePriorStint — filters re-assert the
    // undated-marker shape so a concurrent edit can't be clobbered.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: updated, error } = await (supabase as any)
      .from('employee_employment_episodes')
      .update({
        start_date: r.start,
        end_date: r.end,
        source: 'backfill_201',
        ...(r.exitReason ? { exit_reason: r.exitReason } : {}),
        ...(noteRes.value ? { notes: noteRes.value } : {}),
      })
      .eq('id', m.episodeId)
      .eq('source', 'legacy_array')
      .is('start_date', null)
      .is('end_date', null)
      .select('id')
    if (error) {
      console.error('[backfill] bulk import row failed', r.code, error)
      results.push({ code: r.code, ok: false, error: 'Write failed' })
      continue
    }
    if ((updated ?? []).length === 0) {
      results.push({ code: r.code, ok: false, error: 'Row changed — refresh and retry' })
      continue
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.employee.episode_backfill_date,
      resourceType: 'employee_employment_episodes',
      resourceId: m.episodeId,
      metadata: {
        employee_id: m.employeeId, start: r.start, end: r.end,
        ...(r.exitReason ? { exit_reason: r.exitReason, prior_exit_reason: 'unknown_legacy' } : {}),
        import_batch: batchId,
      },
    })
    // A dated marker may have been skipped earlier — clear the skip so tabs stay consistent.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: skipCleanupError } = await (supabase as any)
      .from('prior_stint_backfill_skips')
      .delete()
      .eq('episode_id', m.episodeId)
    if (skipCleanupError) console.error('[backfill] stale-skip cleanup failed', skipCleanupError)
    results.push({ code: r.code, ok: true, error: null })
  }

  return { ok: true, results }
}

// No revalidatePath: every caller repaints (BackfillWorklistClient run() after every settled attempt, EpisodeEditDialog, ImportPanel after its loop) — one render per click.
