'use server'
// lib/dar/submit-actions.ts
//
// Supervisor-side DAR submit. Until this existed, DARMobileCards imported
// exactly one writer (saveDarEntry → dar_save_entry_locked), whose INSERT
// hardcodes draft_or_submitted='draft' — so a supervisor could save drafts
// forever and the DAR could never reach 'submitted', and upsert_dtr_from_dar
// (which early-returns on 'draft') never fired. Zero DARs had ever been
// submitted as a result.
//
// The engine is shared with the admin form (lib/dar/submit-core.ts); this file
// is only the supervisor's gate:
//   1. gateDarSupervisor(det, date) (= requireSupervisorCoverageOrAdmin, shared with checkFilingGrammar) — admin, primary supervisor,
//      or an active dar_supervisor_coverage window. Redirects on denial.
//   2. periodLockState (fail-closed) for non-admins — same rule saveDarEntry applies, so a
//      submit can't reopen a closed payroll period a draft-save would refuse.
//   3. gate('field_report_submit') — the phone-filed-form bucket (75/hr).

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { gateDarSupervisor } from '@/lib/reports/filing-gates'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { performDarSubmit, resolveEmployeeId, buildDarGrammarSaved, type DarRowInput, type SubmittedRowRef } from '@/lib/dar/submit-core'
import { recordFilingBestEffort, darRef, type RecordFilingDecision } from '@/lib/ai-grammar/record-filing'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { writeHandoverNote } from '@/lib/dar/handover-write'
import type { HeldGuard } from '@/lib/dar/closed-hold-text'
import { MAX_FINAL_TEXT_LENGTH } from '@/lib/ai-grammar/config'

export type HandoverWrite = { shift: 'DS' | 'NS'; notes: string; expectedNotes: string }
export type HandoverResults = Partial<Record<'DS' | 'NS', 'applied' | 'superseded' | 'error'>>

export type SubmitDarForDateInput = {
  detachmentId: string
  workDate: string
  rows: DarRowInput[]
  lateReason?: string | null
  /** Accepted filing suggestions for the handover notes. Honoured ONLY together with the grammar parameter. */
  handoverWrites?: HandoverWrite[]
}

export type SubmitDarForDateResult =
  | { ok: true; rows: SubmittedRowRef[]; submittedAt: string; isLate: boolean; handoverResults?: HandoverResults; held?: HeldGuard[] }
  | { ok?: false; error: string; handoverResults?: HandoverResults }

// Client input is untrusted: keep at most one write per shift, strings only, bounded length.
function validHandoverWrites(v: unknown): HandoverWrite[] {
  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: HandoverWrite[] = []
  for (const w of v) {
    if (out.length >= 2 || typeof w !== 'object' || w === null) continue
    const { shift, notes, expectedNotes } = w as Record<string, unknown>
    if ((shift !== 'DS' && shift !== 'NS') || seen.has(shift)) continue
    if (typeof notes !== 'string' || typeof expectedNotes !== 'string' || notes.length > MAX_FINAL_TEXT_LENGTH || expectedNotes.length > MAX_FINAL_TEXT_LENGTH) continue
    seen.add(shift); out.push({ shift, notes, expectedNotes })
  }
  return out
}

export async function submitDarForDate(
  input: SubmitDarForDateInput,
  // Filing-time AI grammar provenance (spec §17.5.3). Optional: absent => no
  // extra DB work and no recorder call. Validated by recordFilingBestEffort.
  grammar?: { token: string; decisions: RecordFilingDecision[] },
): Promise<SubmitDarForDateResult> {
  // Hoisted ABOVE the try so the OUTER catch can report them too: a write that succeeded followed by a later throw
  // must still say 'applied', otherwise the client would treat the note as not updated and a later blur save could
  // overwrite the stored wording.
  const handoverResults: HandoverResults = {}
  const withResults = <T extends object>(r: T): T & { handoverResults?: HandoverResults } =>
    (Object.keys(handoverResults).length > 0 ? { ...r, handoverResults } : r)
  try {
    // gateDarSupervisor deliberately excludes the period lock and the
    // field_report_submit rate limit; both stay inline below, in their
    // original order after the gate.
    const { access } = await gateDarSupervisor(input.detachmentId, input.workDate)
    const supabase = await createClient()

    // admin-literal-ok: DarRole enum, derived from the admin tier in lib/dar-scope.ts
    if (access.role !== 'admin') {
      const lock = await periodLockState(supabase, input.detachmentId, input.workDate)
      if (lock === 'closed') return { error: 'Payroll period is closed for this date.' }
      const lockError = periodLockMessage(lock)
      if (lockError) return { error: lockError }
    }

    const limit = await gate('field_report_submit', `user:${access.userId}`, {
      userId: access.userId,
      resourceType: 'dar_entries',
      resourceId: `${input.detachmentId}:${input.workDate}`,
    })
    if (!limit.allowed) return { error: rateLimitError(limit, 'field_report_submit').message }

    // access.employeeId is resolved from the session; fall back to the same
    // user_id / linked_user_ids lookup the admin path uses so an admin without
    // a cached employeeId still signs the record.
    const signerEmployeeId = access.employeeId ?? await resolveEmployeeId(supabase, access.userId)

    const res = await performDarSubmit({
      supabase,
      input: {
        detachmentId: input.detachmentId,
        workDate: input.workDate,
        rows: input.rows,
        // Handover notes save through their own panel (SupervisorHandoverPanel
        // → its own action). Submitting an empty array here would be a no-op in
        // the core, but passing them would risk clobbering a note the panel
        // saved a second earlier.
        handover: [],
        lateReason: input.lateReason ?? null,
      },
      signerEmployeeId,
      auditMetadata: { via: 'supervisor_portal', role: access.role },
      attemptedBy: access.userId,
      // admin-literal-ok: DarRole enum, derived from the admin tier in lib/dar-scope.ts
      isAdmin: access.role === 'admin',
    })
    if (!res.ok) return withResults({ error: res.error })

    // Accepted filing suggestions for the handover notes (only ever with a filing). Same server function as before, but it now runs
    // only AFTER the submit succeeded: a report the database refuses (a guard another site already counts) writes nothing,
    // handover wording included. Still before the recorder read-back below, so that read sees the written note. Runs after the
    // scope gate, the period check and the submit limit, with the session client; a failed or thrown write is reported, never
    // fatal (the report is already saved). On a refused submit no write was attempted, so the client keeps its own wording.
    if (grammar) {
      for (const w of validHandoverWrites(input.handoverWrites)) {
        try {
          const r = await writeHandoverNote({ supabase, access, detachmentId: input.detachmentId, workDate: input.workDate, shift: w.shift, notes: w.notes, expectedNotes: w.expectedNotes })
          handoverResults[w.shift] = 'ok' in r ? 'applied' : r.superseded ? 'superseded' : 'error'
        } catch { handoverResults[w.shift] = 'error' }
      }
    }

    if (grammar) {
      // submitDarForDate submits `handover: []` (notes save through their own
      // panel), so it reads back what dar_handover_notes holds now — which
      // already reflects any accepted handover suggestion — and records that
      // alongside the entries the write actually returned (res.rows). It is
      // the SOLE recorder caller on this path; saveHandoverNote never records.
      // A returned .error or a throw skips the recorder (never the save,
      // which already succeeded): recording provenance from a read that did
      // not succeed would lie.
      let handoverReadOk = true
      let handover: Array<{ shift: 'DS' | 'NS'; notes: string }> = []
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: handoverRows, error: handoverErr } = await (supabase as any)
          .from('dar_handover_notes').select('shift, notes')
          .eq('detachment_id', input.detachmentId).eq('work_date', input.workDate)
        if (handoverErr) {
          handoverReadOk = false
          console.error('ai-grammar: DAR supervisor handover read-back failed — skipping filing recorder', handoverErr)
        } else {
          handover = ((handoverRows ?? []) as Array<{ shift: 'DS' | 'NS'; notes: string | null }>)
            .map((h) => ({ shift: h.shift, notes: h.notes ?? '' }))
        }
      } catch (readBackErr) {
        handoverReadOk = false
        console.error('ai-grammar: DAR supervisor handover read-back threw — skipping filing recorder', readBackErr)
      }
      if (handoverReadOk) {
        await recordFilingBestEffort({
          kind: 'dar', surface: 'dar-supervisor', actor: access.userId, token: grammar.token,
          target: { reportRef: darRef(input.detachmentId, input.workDate) },
          saved: buildDarGrammarSaved(input.rows, handover, res.rows),
          decisions: grammar.decisions,
        })
      }
    }

    // ('supervisor','dar.late_submission') was seeded 2026-06-04 with a real
    // audience, DELETED 2026-07-21 as a "declared-but-dead row, 0 call sites"
    // (`20260721160001`), and then #1032 added this sender without restoring the
    // row — so the comment that used to sit here, claiming the row existed, was
    // false for the whole time this code has shipped. With no row,
    // `metaOrDefault` gives `route_via_registry:false`, dispatch falls back to
    // legacy, and `notifySupervisors` resolves only THIS site's own supervisors
    // and coverers: at a two-supervisor site the filer was notifying themselves
    // and no admin heard about a late DAR at all.
    // `20260914...restore_dar_late_submission_registry_row` restores the
    // 2026-06-04 audience and sets `route_via_registry:true` so the three admin
    // legs actually resolve. `isLate` is the server's own recompute, not the
    // client's claim.
    if (res.isLate) {
      try {
        await notifySupervisors({
          allFailed: 'queue',
          type: 'dar.late_submission',
          priority: 'medium',
          detachmentId: input.detachmentId,
          title: `DAR submitted late · ${input.workDate}`,
          body: input.lateReason?.trim()
            ? `Submitted past the deadline. Reason given: ${input.lateReason.trim()}`
            : 'Submitted past the deadline. No reason was recorded.',
          payload: {
            work_date: input.workDate,
            dar_url: `/dashboard/admin/manhour/dar/${input.detachmentId}/${input.workDate}`,
            late_reason: input.lateReason ?? null,
            role: access.role,
          },
        })
      } catch (notifyErr) {
        // The DAR is already committed — a dropped notification must not read
        // to the supervisor as a failed submit.
        console.error('[submitDarForDate] late notify failed', notifyErr)
      }
    }

    // The supervisor is standing on this page; revalidating makes the
    // server-rendered summary counts ("N submitted") and the enrollment strips
    // honest on the next paint. Deliberately NOT paired with router.refresh()
    // on the client — that would render the page twice for one tap.
    revalidatePath(`/dashboard/supervisors-portal/daily-reports/${input.workDate}/dar`)

    return withResults({ ok: true as const, rows: res.rows, submittedAt: res.signedAt, isLate: res.isLate, ...(res.held ? { held: res.held } : {}) })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return withResults({ error: e?.message ?? 'Failed to submit the DAR.' })
  }
}
