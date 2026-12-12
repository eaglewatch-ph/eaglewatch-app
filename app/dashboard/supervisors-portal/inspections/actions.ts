'use server'

// Supervisor filing action for Post Inspections (PR3).
// Gate: requireSupervisorOrAdmin + detachment membership — NOT the admin
// RBAC section gates (those guard the admin settings/builder surface).
// Integrity: inspection_date, round_no, distance_m and filed_at all derive
// from SERVER state (server clock, detachment coords, DB now()); the client
// only supplies answers, guard choice, shift, and raw GPS coords.

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { processSubmissionFindings } from '@/lib/post-inspections/process-findings'
import { hasSupervisorCoverage } from '@/lib/dar-scope'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { haversineKm } from '@/lib/geo/haversine'
import { rowToDraft } from '@/lib/post-inspections/load-form'
import { answersToRows, validateAnswers, type AnswerMap } from '@/lib/post-inspections/filing'
import { inferRound, inspectionDateForShift, phtMinuteOfDay } from '@/lib/post-inspections/rounds'
import type { InspectionQuestionRow, InspectionRoundWindow, InspectionShift } from '@/lib/post-inspections/types'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'

export type SubmitInspectionInput = {
  detachmentId: string
  postId: string
  shift: InspectionShift
  templateVersionId: string
  /** question_key → value; photo values are the uploaded URLs. */
  answers: AnswerMap
  guardId: string | null
  /** Free-text guard name when the guard isn't in the roster (guardId null). */
  guardNameManual: string | null
  /** The DAR row the prefill came from (recorded even when the guard is changed). */
  darEntryId: string | null
  latitude: number | null
  longitude: number | null
  accuracyM: number | null
}

export type SubmitInspectionResult =
  | { ok: true; submissionId: string; roundNo: number | null; inspectionDate: string }
  | { error: string }

export async function submitInspection(input: SubmitInspectionInput): Promise<SubmitInspectionResult> {
  try {
    const access = await requireSupervisorOrAdmin()

    // RBAC v2: requireSupervisorOrAdmin proves the role; requireSectionEdit
    // narrows WHICH admin, keyed to this page's section (reports-supervisor).
    // Supervisors pass through requireSectionEdit untouched — admins only.
    const rbacGate = await requireSectionEdit('reports-supervisor')
    if (!rbacGate.ok) return { error: rbacGate.error }

    if (input.shift !== 'DS' && input.shift !== 'NS') return { error: 'Invalid shift.' }

    // Server-clock date attribution, hoisted above the access check so the
    // covering-supervisor fallback judges authority for the correct
    // operational day (an NS filing at 02:00 belongs to yesterday's date).
    const nowMs = Date.now()
    const inspectionDate = inspectionDateForShift(input.shift, nowMs)

    // Rate limit before any DB work — including the covering-supervisor
    // fallback query just below. The membership check above is a free
    // in-memory array lookup (access.detachmentIds), so it can run first;
    // but the DB fallback (hasSupervisorCoverage) must sit BEHIND the gate,
    // or a non-member could hammer that un-rate-limited query. 75/hr matches
    // soundoff_submit — the ANE worst case is ~24 required checks per shift,
    // so real filing never hits it.
    const limit = await gate('inspection_submit', `user:${access.userId}`, { userId: access.userId })
    if (!limit.allowed) return { error: rateLimitError(limit, 'inspection_submit').message }

    if (!access.detachmentIds.includes(input.detachmentId)) {
      // Not a direct member — fall back to an active DAR covering-supervisor
      // window for this filing's operational date (DAR precedent). RLS
      // beneath admits the covering supervisor's insert too.
      // isCoveringSupervisor throws on a read error: "could not verify" (retryable), not the raw exception text (#2894).
      let covered: boolean
      try { covered = await hasSupervisorCoverage(input.detachmentId, inspectionDate) } catch (e) {
        // requireSupervisorOrAdmin inside the lookup redirects to /login when the session ended: let it reach the outer handler (invariant 7).
        if (e && typeof e === 'object' && 'digest' in e && String((e as { digest: string }).digest).startsWith('NEXT_REDIRECT')) throw e
        return { ...ROLE_CHECK_RETRY }
      }
      if (!covered) {
        // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
        // Checked after the coverage window, which a covering supervisor holds independently of the direct-assignment read.
        if (access.readFailed) return { ...ROLE_CHECK_RETRY }
        return { error: "You don't have access to this detachment." }
      }
      // Covered, but the employee-link read failed (employeeId null): filing now would store an empty submitted_by_employee_id.
      // "Could not verify" (retryable); admins legitimately carry a null employeeId and stay exempt.
      if (!access.isAdmin && access.readFailed && !access.employeeId) return { ...ROLE_CHECK_RETRY }
    }

    // Server-side mirror of the client GPS rule (super admin exempt — same
    // relaxation as useIsSuperAdmin/LocationCapture on the client).
    if ((input.latitude === null || input.longitude === null) && !access.roles.includes('super_admin')) {
      return { error: 'GPS location is required.' }
    }

    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */

    // Load + verify everything server-side in parallel.
    const [config, post, version, tpl, windowsRes] = await Promise.all([
      (supabase as any).from('inspection_configs')
        .select('enabled').eq('detachment_id', input.detachmentId).maybeSingle(),
      (supabase as any).from('detachment_posts')
        .select('id, post_name, detachment_id, is_active').eq('id', input.postId).maybeSingle(),
      (supabase as any).from('inspection_template_versions')
        .select('id, template_id, published_at').eq('id', input.templateVersionId).maybeSingle(),
      (supabase as any).from('inspection_templates')
        .select('id, detachment_id').eq('detachment_id', input.detachmentId).maybeSingle(),
      (supabase as any).from('inspection_round_windows')
        .select('*').eq('detachment_id', input.detachmentId).eq('shift', input.shift),
    ])
    if (!config.data?.enabled) return { error: 'Post inspections are not enabled for this detachment.' }
    if (!post.data || post.data.detachment_id !== input.detachmentId || !post.data.is_active) {
      return { error: 'Unknown or inactive post.' }
    }
    // The submission pins the version it was FILED on (spec): accept any
    // published version of this detachment's template, not only current —
    // an admin publishing mid-filing must not eat the supervisor's work.
    if (!version.data || !tpl.data || version.data.template_id !== tpl.data.id || !version.data.published_at) {
      return { error: 'This form version is no longer valid — reload and try again.' }
    }

    const { data: questionRows } = await (supabase as any)
      .from('inspection_questions')
      .select('*').eq('version_id', input.templateVersionId).order('sort_order').limit(1000)
    const qRows = (questionRows ?? []) as InspectionQuestionRow[]
    if (qRows.length === 0) return { error: 'This form has no questions — reload and try again.' }
    const questions = qRows.map(rowToDraft)

    const validationErrors = validateAnswers(questions, input.answers)
    if (validationErrors.length > 0) return { error: validationErrors.join(' ') }

    // Server-clock round attribution (never the phone's clock). inspectionDate
    // was already computed above (before the access check).
    const minute = phtMinuteOfDay(nowMs)
    const windows = (windowsRes.data ?? []) as InspectionRoundWindow[]
    const roundNo = inferRound(windows, input.shift, minute)

    // Guard snapshot: name resolved server-side from employees, never trusted
    // from the client when an id is given.
    let guardName: string | null = null
    if (input.guardId) {
      const { data: guard } = await (supabase as any)
        .from('employees').select('id, full_name').eq('id', input.guardId).maybeSingle()
      if (!guard) return { error: 'Selected guard not found.' }
      guardName = guard.full_name
    } else {
      guardName = input.guardNameManual?.trim() || null
    }

    // Quadrant of the post (unique membership) + detachment coords for
    // distance + the prefill DAR row's guard (truthful change-detection).
    const [{ data: membership }, { data: det }, { data: darRow }] = await Promise.all([
      (supabase as any).from('inspection_quadrant_posts')
        .select('quadrant_id').eq('post_id', input.postId).maybeSingle(),
      (supabase as any).from('detachments')
        .select('latitude, longitude').eq('id', input.detachmentId).maybeSingle(),
      input.darEntryId
        ? (supabase as any).from('dar_entries')
            .select('guard_id').eq('id', input.darEntryId).maybeSingle()
        : Promise.resolve({ data: null }),
    ])
    let distanceM: number | null = null
    if (
      input.latitude !== null && input.longitude !== null &&
      det?.latitude != null && det?.longitude != null
    ) {
      distanceM = Math.round(haversineKm(input.latitude, input.longitude, det.latitude, det.longitude) * 1000)
    }

    const answerRows = answersToRows(questions, input.answers, Object.fromEntries(qRows.map((r) => [r.question_key, r.id])))
    if (answerRows.length === 0) return { error: 'Answer at least one question before submitting.' }

    const { data: submissionId, error } = await (supabase as any).rpc('insert_inspection_submission', {
      p_submission: {
        detachment_id: input.detachmentId,
        post_id: input.postId,
        post_name_snapshot: post.data.post_name ?? '',
        quadrant_id: membership?.quadrant_id ?? '',
        shift: input.shift,
        round_no: roundNo === null ? '' : String(roundNo),
        inspection_date: inspectionDate,
        template_version_id: input.templateVersionId,
        submitted_by: access.userId,
        submitted_by_employee_id: access.employeeId ?? '',
        guard_id: input.guardId ?? '',
        guard_name_snapshot: guardName ?? '',
        dar_entry_id: input.darEntryId ?? '',
        latitude: input.latitude === null ? '' : String(input.latitude),
        longitude: input.longitude === null ? '' : String(input.longitude),
        accuracy_m: input.accuracyM === null ? '' : String(input.accuracyM),
        distance_m: distanceM === null ? '' : String(distanceM),
      },
      p_answers: answerRows,
    })
    if (error) return { error: retiredRefMessage(error) ?? error.message }
    /* eslint-enable @typescript-eslint/no-explicit-any */

    // Turn the just-stored flags + distance + burst into findings. Runs via
    // after() so it executes AFTER the response flushes (reliable on Vercel —
    // a bare dangling promise can be dropped) without adding latency to the
    // supervisor's submit; wrapped so a findings error never surfaces.
    after(async () => {
      try { await processSubmissionFindings(submissionId as string) } catch { /* best-effort */ }
    })

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.submit,
      resourceType: 'inspection_submissions',
      resourceId: submissionId as string,
      metadata: {
        detachment_id: input.detachmentId,
        post_id: input.postId,
        shift: input.shift,
        round_no: roundNo,
        inspection_date: inspectionDate,
        flagged_answers: answerRows.filter((r) => r.flagged).length,
        guard_changed_from_dar: input.darEntryId ? ((darRow?.guard_id ?? null) !== input.guardId) : false,
        distance_m: distanceM,
      },
    }).catch(() => {})

    revalidatePath('/dashboard/supervisors-portal/inspections')
    revalidatePath('/dashboard/supervisors-portal/daily-reports')
    return { ok: true, submissionId: submissionId as string, roundNo, inspectionDate }
  } catch (e) {
    if (e && typeof e === 'object' && 'digest' in e && String((e as { digest: string }).digest).startsWith('NEXT_REDIRECT')) {
      throw e
    }
    return { error: e instanceof Error ? e.message : 'Failed to submit inspection.' }
  }
}
