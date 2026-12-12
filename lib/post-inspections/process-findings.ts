// lib/post-inspections/process-findings.ts
//
// Server-only. Derives findings for a submission and upserts them idempotently
// (dedupe_key). Runs via the service-role admin client because findings are
// system rows (a portal supervisor can't INSERT them under RLS). Best-effort:
// callers wrap in try/catch so finding generation never fails a filing. When
// the admin client isn't configured (dev), it no-ops (like the audit-log read
// in load-compliance.ts). Detector thresholds are read per-detachment from
// inspection_configs (falling back to DEFAULT_DETECTOR_THRESHOLDS).

import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { rowToDraft } from './load-form'
import { inspectionDateForShift } from './rounds'
import { coveredByShift, shiftEndMinuteFor } from './coverage'
import { newSeriousFindings, buildSeriousAlertMessage } from './serious-alert'
import {
  deriveAnswerFindings, deriveDistanceFinding, deriveBackfillFinding,
  DEFAULT_DETECTOR_THRESHOLDS,
  type DerivedFinding, type FindingSubmission, type FindingAnswer, type DetectorThresholds,
} from './findings'
import type { QuestionDraft } from './form'
import type {
  InspectionAssignment, InspectionQuadrantPost, InspectionRoundWindow, InspectionShift, PoolPost,
} from './types'

/* eslint-disable @typescript-eslint/no-explicit-any */

async function loadThresholds(sb: any, detachmentId: string): Promise<DetectorThresholds> {
  const { data } = await sb.from('inspection_configs')
    .select('distance_threshold_m, backfill_min_count, backfill_window_min, backfill_near_end_min')
    .eq('detachment_id', detachmentId).maybeSingle()
  if (!data) return DEFAULT_DETECTOR_THRESHOLDS
  return {
    distanceThresholdM: data.distance_threshold_m ?? DEFAULT_DETECTOR_THRESHOLDS.distanceThresholdM,
    backfillMinCount: data.backfill_min_count ?? DEFAULT_DETECTOR_THRESHOLDS.backfillMinCount,
    backfillWindowMin: data.backfill_window_min ?? DEFAULT_DETECTOR_THRESHOLDS.backfillWindowMin,
    backfillNearEndMin: data.backfill_near_end_min ?? DEFAULT_DETECTOR_THRESHOLDS.backfillNearEndMin,
  }
}

async function upsertFindings(sb: any, detachmentId: string, findings: DerivedFinding[]): Promise<void> {
  const CHUNK = 500
  for (let i = 0; i < findings.length; i += CHUNK) {
    const batch = findings.slice(i, i + CHUNK)
    if (batch.length === 0) continue
    await sb.from('inspection_findings').upsert(
      batch.map((f) => ({
        detachment_id: detachmentId,
        submission_id: f.submissionId,
        kind: f.kind,
        severity: f.severity,
        title: f.title,
        details: f.details,
        dedupe_key: f.dedupeKey,
      })),
      { onConflict: 'dedupe_key', ignoreDuplicates: true },
    )
  }
}

/**
 * Derive + upsert all findings implied by one submission: its flagged answers,
 * its distance, and (re-scanning the filer's shift-day) the backfill pattern.
 * Idempotent — safe to call repeatedly. Used on the submit hot path (one row).
 */
export async function processSubmissionFindings(submissionId: string): Promise<void> {
  if (!hasAdminClient()) return
  const sb = createAdminClient() as any

  const { data: s } = await sb.from('inspection_submissions')
    .select('id, detachment_id, submitted_by, shift, filed_at, distance_m, template_version_id, voided_at, post_name_snapshot')
    .eq('id', submissionId).maybeSingle()
  if (!s || s.voided_at) return // voided submissions don't spawn findings

  const submission: FindingSubmission = {
    id: s.id, detachment_id: s.detachment_id, submitted_by: s.submitted_by,
    shift: s.shift, filed_at: s.filed_at, distance_m: s.distance_m,
  }

  const [{ data: answers }, { data: qRows }, thresholds] = await Promise.all([
    sb.from('inspection_answers')
      .select('question_id, question_key, flagged, flag_severity, value_choice, value_text, value_number, value_time')
      .eq('submission_id', submissionId),
    sb.from('inspection_questions').select('*').eq('version_id', s.template_version_id).order('sort_order'),
    loadThresholds(sb, submission.detachment_id),
  ])
  const questions = ((qRows ?? []) as any[]).map(rowToDraft)

  const findings: DerivedFinding[] = [
    ...deriveAnswerFindings(submission, (answers ?? []) as FindingAnswer[], questions),
  ]
  const dist = deriveDistanceFinding(submission, thresholds)
  if (dist) findings.push(dist)

  const backfill = await deriveBackfillForFiler(sb, submission, thresholds)
  if (backfill) findings.push(backfill)

  // Capture pre-existing serious dedupe_keys BEFORE the upsert so "new" is
  // unambiguous (upsertFindings uses ignoreDuplicates, which keeps the FIRST
  // row — after upsert we can no longer tell which keys were just inserted).
  const seriousDerived = findings.filter((d) => d.severity === 'serious')
  let preExistingSerious = new Set<string>()
  if (seriousDerived.length > 0) {
    const { data } = await sb.from('inspection_findings')
      .select('dedupe_key').in('dedupe_key', seriousDerived.map((d) => d.dedupeKey))
    preExistingSerious = new Set(((data ?? []) as { dedupe_key: string }[]).map((r) => r.dedupe_key))
  }

  await upsertFindings(sb, submission.detachment_id, findings)

  // Optional immediate serious-finding alert for NEWLY-created serious
  // findings only (a re-scan of the same submission never re-alerts). The
  // registry kind `post_inspections.serious_finding` is seeded default-OFF —
  // notifyAdmins no-ops when disabled, so this is silent until an admin opts
  // in. Best-effort: must never fail a filing.
  try {
    const fresh = newSeriousFindings(seriousDerived, preExistingSerious)
    if (fresh.length > 0) {
      const { data: det } = await sb.from('detachments').select('name').eq('id', submission.detachment_id).maybeSingle()
      const { title, body } = buildSeriousAlertMessage(det?.name ?? 'Detachment', s.post_name_snapshot ?? 'post', fresh)
      await notifyAdmins({
        allFailed: 'queue',
        type: 'post_inspections.serious_finding', priority: 'high',
        detachmentId: submission.detachment_id, resourceType: 'inspection_submissions', resourceId: submission.id,
        title, body, payload: { count: fresh.length, submission_id: submission.id },
      })
    }
  } catch (err) { console.error('[processSubmissionFindings] serious alert failed', err) }
}

async function deriveBackfillForFiler(
  sb: any, submission: FindingSubmission, thresholds: DetectorThresholds,
): Promise<DerivedFinding | null> {
  const effDate = inspectionDateForShift(submission.shift, Date.parse(submission.filed_at))
  // filed_at bounds that contain the effective day (DS = same PHT day; NS runs
  // to noon next day). A wide superset window; filtered to effDate in JS below.
  // day-bounds-ok: only an anchor for the [-12h, +42h] fetch below, which covers the whole PHT day plus a night shift; rows are filtered to effDate in JS.
  const gte = `${effDate}T00:00:00Z`
  const [{ data: subsRaw }, { data: windows }, { data: assignments }, { data: posts }, { data: membership }] =
    await Promise.all([
      sb.from('inspection_submissions')
        .select('id, detachment_id, submitted_by, shift, filed_at, distance_m, post_id, voided_at')
        .eq('detachment_id', submission.detachment_id)
        .eq('submitted_by', submission.submitted_by)
        .eq('shift', submission.shift)
        .is('voided_at', null)
        .gte('filed_at', new Date(Date.parse(gte) - 12 * 3600 * 1000).toISOString())
        .lte('filed_at', new Date(Date.parse(gte) + 42 * 3600 * 1000).toISOString()),
      sb.from('inspection_round_windows').select('*')
        .eq('detachment_id', submission.detachment_id).eq('shift', submission.shift),
      sb.from('inspection_assignments').select('*').eq('detachment_id', submission.detachment_id).eq('shift', submission.shift).eq('is_active', true),
      sb.from('detachment_posts').select('id, post_code, post_name, shift_filter, command_role, post_type, is_active, display_order').eq('detachment_id', submission.detachment_id),
      sb.from('inspection_quadrant_posts')
        .select('quadrant_id, post_id, inspection_quadrants!inner(detachment_id)')
        .eq('inspection_quadrants.detachment_id', submission.detachment_id),
    ])

  const covered = coveredByShift(
    (assignments ?? []) as InspectionAssignment[], (posts ?? []) as PoolPost[],
    (membership ?? []) as InspectionQuadrantPost[],
  ).get(submission.shift) ?? new Set<string>()
  const inShiftDay = ((subsRaw ?? []) as any[]).filter((r) =>
    covered.has(r.post_id)
    && inspectionDateForShift(r.shift, Date.parse(r.filed_at)) === effDate)
  if (inShiftDay.length === 0) return null

  const shiftEndMinute = shiftEndMinuteFor((windows ?? []) as InspectionRoundWindow[], submission.shift)
  return deriveBackfillFinding(inShiftDay as FindingSubmission[], shiftEndMinute, thresholds)
}

/**
 * Retro/backfill: (re)derive findings for every non-voided submission in
 * [from, to] in a SINGLE pass. Loads reference data (windows/assignments/
 * posts/membership/thresholds) + submissions + answers + pinned questions ONCE
 * for the whole range, derives per-submission flag/distance findings, and
 * derives the backfill pattern ONCE per (filer × shift × effective-day) group
 * — no per-submission re-querying or repeated backfill recomputation.
 */
export async function backfillDetachmentFindings(
  detachmentId: string, from: string, to: string,
): Promise<{ processed: number }> {
  if (!hasAdminClient()) return { processed: 0 }
  const sb = createAdminClient() as any

  const [subsData, thresholds, refData] = await Promise.all([
    // Range-paginated so a long period / busy detachment can't silently hit
    // PostgREST's max_rows=1000 cap (the old per-submission loop had no such
    // batch, so this is a new fetch that must page through all rows).
    fetchAllRows<any>(() => sb.from('inspection_submissions')
      .select('id, detachment_id, submitted_by, shift, filed_at, distance_m, template_version_id, post_id')
      .eq('detachment_id', detachmentId)
      .gte('inspection_date', from).lte('inspection_date', to)
      .is('voided_at', null)
      .order('id')),
    loadThresholds(sb, detachmentId),
    Promise.all([
      sb.from('inspection_round_windows').select('*').eq('detachment_id', detachmentId),
      sb.from('inspection_assignments').select('*').eq('detachment_id', detachmentId).eq('is_active', true),
      sb.from('detachment_posts').select('id, post_code, post_name, shift_filter, command_role, post_type, is_active, display_order').eq('detachment_id', detachmentId),
      sb.from('inspection_quadrant_posts')
        .select('quadrant_id, post_id, inspection_quadrants!inner(detachment_id)')
        .eq('inspection_quadrants.detachment_id', detachmentId),
    ]),
  ])
  const subs = subsData as any[]
  if (subs.length === 0) return { processed: 0 }
  const [{ data: windows }, { data: assignments }, { data: posts }, { data: membership }] = refData

  // Answers for every submission. Chunk the id list (bounds .in() URL length)
  // AND range-paginate each chunk (bounds max_rows=1000) so neither a large
  // form (many answers/submission) nor a big range silently drops rows.
  const subIds = subs.map((s) => s.id) as string[]
  const ANSWER_SUB_CHUNK = 80
  const answerRows: (FindingAnswer & { submission_id: string })[] = []
  for (let i = 0; i < subIds.length; i += ANSWER_SUB_CHUNK) {
    const chunk = subIds.slice(i, i + ANSWER_SUB_CHUNK)
    // inspection_answers has no `id` — its PK is (submission_id, question_id),
    // which is also the ordering below, so paging is already total.
    const rows = await fetchAllRows<FindingAnswer & { submission_id: string }>(
      () =>
        sb.from('inspection_answers')
          .select('submission_id, question_id, question_key, flagged, flag_severity, value_choice, value_text, value_number, value_time')
          .in('submission_id', chunk)
          .order('submission_id').order('question_id'),
      1000,
      { tiebreak: ['submission_id', 'question_id'] },
    )
    answerRows.push(...rows)
  }
  const answersBySub = new Map<string, FindingAnswer[]>()
  for (const a of answerRows) {
    const arr = answersBySub.get(a.submission_id) ?? []
    arr.push(a)
    answersBySub.set(a.submission_id, arr)
  }

  // Questions per distinct pinned template version (loaded once each).
  const versionIds = [...new Set(subs.map((s) => s.template_version_id))] as string[]
  const questionsByVersion = new Map<string, QuestionDraft[]>()
  await Promise.all(versionIds.map(async (vid) => {
    const { data } = await sb.from('inspection_questions').select('*').eq('version_id', vid).order('sort_order')
    questionsByVersion.set(vid, ((data ?? []) as any[]).map(rowToDraft))
  }))

  const covered = coveredByShift(
    (assignments ?? []) as InspectionAssignment[], (posts ?? []) as PoolPost[],
    (membership ?? []) as InspectionQuadrantPost[],
  )
  const shiftEnd: Record<InspectionShift, number> = {
    DS: shiftEndMinuteFor((windows ?? []) as InspectionRoundWindow[], 'DS'),
    NS: shiftEndMinuteFor((windows ?? []) as InspectionRoundWindow[], 'NS'),
  }

  const findings: DerivedFinding[] = []
  // Per-submission flag + distance (apply to any submission, not just covered).
  for (const s of subs) {
    const submission: FindingSubmission = {
      id: s.id, detachment_id: s.detachment_id, submitted_by: s.submitted_by,
      shift: s.shift, filed_at: s.filed_at, distance_m: s.distance_m,
    }
    findings.push(...deriveAnswerFindings(submission, answersBySub.get(s.id) ?? [], questionsByVersion.get(s.template_version_id) ?? []))
    const dist = deriveDistanceFinding(submission, thresholds)
    if (dist) findings.push(dist)
  }

  // Backfill: once per (filer × shift × effective-day) group, over covered posts.
  const groups = new Map<string, FindingSubmission[]>()
  for (const s of subs) {
    if (!(covered.get(s.shift as InspectionShift)?.has(s.post_id))) continue
    const effDate = inspectionDateForShift(s.shift, Date.parse(s.filed_at))
    const key = `${s.submitted_by}|${s.shift}|${effDate}`
    const arr = groups.get(key) ?? []
    arr.push({ id: s.id, detachment_id: s.detachment_id, submitted_by: s.submitted_by, shift: s.shift, filed_at: s.filed_at, distance_m: s.distance_m })
    groups.set(key, arr)
  }
  for (const groupSubs of groups.values()) {
    const bf = deriveBackfillFinding(groupSubs, shiftEnd[groupSubs[0].shift], thresholds)
    if (bf) findings.push(bf)
  }

  await upsertFindings(sb, detachmentId, findings)
  return { processed: subs.length }
}

/* eslint-enable @typescript-eslint/no-explicit-any */
