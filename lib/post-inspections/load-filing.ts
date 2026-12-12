// lib/post-inspections/load-filing.ts
//
// Server loaders for the supervisor filing surface (PR3). Server-only.
// RLS scopes everything: supervisors only see their own detachments'
// settings/templates/submissions (policies from PR1/PR2/PR3 migrations).

import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { rowToDraft } from './load-form'
import { loadInspectionSettings } from './load-settings'
import type { QuestionDraft } from './form'
import type {
  InspectionQuestionRow, InspectionSettingsBundle, InspectionShift, SubmissionLite,
} from './types'

export type DarPrefillEntry = {
  dar_entry_id: string
  post_id: string
  shift: InspectionShift
  guard_id: string | null
  guard_name: string | null
}

export type FilingHomeData = {
  settings: InspectionSettingsBundle
  /** Published question count > 0 means the form is ready to file. */
  publishedVersionId: string | null
  /** Submissions for the given inspection_date (both shifts). */
  submissions: SubmissionLite[]
  /** Today's DAR entries on the assignments' supervisory posts (who held each area). */
  supervisoryDar: DarPrefillEntry[]
}

/**
 * Everything the filing home needs for one detachment + inspection date.
 * Guard names are resolved in one batched employees lookup.
 */
export async function loadFilingHome(detachmentId: string, date: string): Promise<FilingHomeData | null> {
  const settings = await loadInspectionSettings(detachmentId)
  if (!settings) return null
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const supervisoryPostIds = [...new Set(settings.assignments.map((a) => a.supervisory_post_id))]
  const [tpl, subs, dar] = await Promise.all([
    (supabase as any).from('inspection_templates')
      .select('current_version_id').eq('detachment_id', detachmentId).maybeSingle(),
    (supabase as any).from('inspection_submissions')
      .select('id, post_id, shift, round_no, filed_at')
      .eq('detachment_id', detachmentId).eq('inspection_date', date)
      .order('filed_at', { ascending: true })
      .limit(2000),
    supervisoryPostIds.length > 0
      ? (supabase as any).from('dar_entries')
          .select('id, post_id, shift, guard_id')
          .eq('detachment_id', detachmentId).eq('work_date', date)
          .in('post_id', supervisoryPostIds)
      : Promise.resolve({ data: [] }),
  ])
  const darRows = (dar.data ?? []) as { id: string; post_id: string; shift: InspectionShift; guard_id: string | null }[]
  const guardIds = [...new Set(darRows.map((r) => r.guard_id).filter(Boolean))] as string[]
  let names = new Map<string, string>()
  if (guardIds.length > 0) {
    const guards = await selectInChunks<{ id: string; full_name: string }>(guardIds, (chunk) =>
      (supabase as any).from('employees').select('id, full_name').in('id', chunk),
    )
    names = new Map(guards.map((g) => [g.id, g.full_name]))
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return {
    settings,
    publishedVersionId: tpl.data?.current_version_id ?? null,
    submissions: (subs.data ?? []) as SubmissionLite[],
    supervisoryDar: darRows.map((r) => ({
      dar_entry_id: r.id, post_id: r.post_id, shift: r.shift,
      // Orphaned guard_id (employee row gone) → 'Unknown', never a null that
      // renders as "no guard held this post".
      guard_id: r.guard_id, guard_name: r.guard_id ? (names.get(r.guard_id) ?? 'Unknown') : null,
    })),
  }
}

export type FilingFormData = {
  detachment: { id: string; name: string; latitude: number | null; longitude: number | null }
  post: { id: string; post_code: string; post_name: string }
  versionId: string
  questions: QuestionDraft[]
  questionIdByKey: Record<string, string>
  /** DAR row for THIS post+shift+date (the prefill), if one exists. */
  prefill: DarPrefillEntry | null
  /** All guards on today's DAR for the detachment — the "change guard" choices. */
  rosterGuards: { guardId: string; name: string; postCode: string; shift: InspectionShift }[]
}

/**
 * Everything the filing form needs. Returns null when the detachment/post
 * is missing, inspections are not enabled, or no published form exists.
 */
export async function loadFilingForm(
  detachmentId: string, postId: string, shift: InspectionShift, date: string,
): Promise<FilingFormData | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [det, post, config, tpl] = await Promise.all([
    (supabase as any).from('detachments')
      .select('id, name, latitude, longitude').eq('id', detachmentId).maybeSingle(),
    (supabase as any).from('detachment_posts')
      .select('id, post_code, post_name, detachment_id, is_active')
      .eq('id', postId).maybeSingle(),
    (supabase as any).from('inspection_configs')
      .select('enabled').eq('detachment_id', detachmentId).maybeSingle(),
    (supabase as any).from('inspection_templates')
      .select('id, current_version_id').eq('detachment_id', detachmentId).maybeSingle(),
  ])
  if (!det.data || !post.data || post.data.detachment_id !== detachmentId) return null
  if (!config.data?.enabled || !tpl.data?.current_version_id) return null

  const versionId = tpl.data.current_version_id as string
  const [{ data: questionRows }, { data: darRows }] = await Promise.all([
    (supabase as any).from('inspection_questions')
      .select('*').eq('version_id', versionId).order('sort_order').limit(1000),
    (supabase as any).from('dar_entries')
      .select('id, post_id, shift, guard_id')
      .eq('detachment_id', detachmentId).eq('work_date', date),
  ])
  const qRows = (questionRows ?? []) as InspectionQuestionRow[]
  const dar = (darRows ?? []) as { id: string; post_id: string; shift: InspectionShift; guard_id: string | null }[]

  const guardIds = [...new Set(dar.map((r) => r.guard_id).filter(Boolean))] as string[]
  let guards: { id: string; full_name: string }[] = []
  if (guardIds.length > 0) {
    guards = await selectInChunks<{ id: string; full_name: string }>(guardIds, (chunk) =>
      (supabase as any).from('employees').select('id, full_name').in('id', chunk),
    )
  }
  const nameById = new Map(guards.map((g) => [g.id, g.full_name]))

  // Post codes for the roster-guard labels ("R. Cruz — T1-2").
  const postIds = [...new Set(dar.map((r) => r.post_id))]
  let postCodeById = new Map<string, string>()
  if (postIds.length > 0) {
    const postRows = await selectInChunks<{ id: string; post_code: string }>(postIds, (chunk) =>
      (supabase as any).from('detachment_posts').select('id, post_code').in('id', chunk),
    )
    postCodeById = new Map(postRows.map((p) => [p.id, p.post_code]))
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  const prefillRow = dar.find((r) => r.post_id === postId && r.shift === shift) ?? null
  return {
    detachment: det.data as FilingFormData['detachment'],
    post: { id: post.data.id, post_code: post.data.post_code, post_name: post.data.post_name },
    versionId,
    questions: qRows.map(rowToDraft),
    questionIdByKey: Object.fromEntries(qRows.map((r) => [r.question_key, r.id])),
    prefill: prefillRow
      ? {
          dar_entry_id: prefillRow.id, post_id: prefillRow.post_id, shift: prefillRow.shift,
          guard_id: prefillRow.guard_id,
          // Orphaned guard_id → 'Unknown' (matches rosterGuards' fallback);
          // null only when the DAR row itself has no guard.
          guard_name: prefillRow.guard_id ? (nameById.get(prefillRow.guard_id) ?? 'Unknown') : null,
        }
      : null,
    rosterGuards: dar
      .filter((r) => r.guard_id)
      .map((r) => ({
        guardId: r.guard_id as string,
        name: nameById.get(r.guard_id as string) ?? 'Unknown',
        postCode: postCodeById.get(r.post_id) ?? '',
        shift: r.shift,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/** Today's filed/required counts for the daily-reports cross-link card. */
export async function loadInspectionDayCount(
  detachmentId: string, date: string,
): Promise<{ enabled: boolean; filed: number; required: number }> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  // Config first: most detachments have inspections disabled — skip the
  // assignments + count queries entirely for them.
  const config = await (supabase as any).from('inspection_configs')
    .select('enabled').eq('detachment_id', detachmentId).maybeSingle()
  if (!config.data?.enabled) return { enabled: false, filed: 0, required: 0 }

  const [assignments, subs] = await Promise.all([
    (supabase as any).from('inspection_assignments')
      .select('required_checks_per_shift, is_active').eq('detachment_id', detachmentId).eq('is_active', true),
    (supabase as any).from('inspection_submissions')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId).eq('inspection_date', date),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const required = ((assignments.data ?? []) as { required_checks_per_shift: number }[])
    .reduce((sum, a) => sum + a.required_checks_per_shift, 0)
  return { enabled: true, filed: subs.count ?? 0, required }
}
