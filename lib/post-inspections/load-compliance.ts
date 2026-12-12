// lib/post-inspections/load-compliance.ts
//
// Server-only loaders for the Post Inspections audit page (PR4). The
// page/actions layer gates access (requireAdminSection / requireAdmin);
// queries run as the user, so RLS applies underneath (see the migration's
// is_inspection_supervisor predicate). The one exception is audit_log,
// which is service-role read only (writer precedent in lib/audit-log.ts) —
// degrades to an empty amend history when the admin client isn't configured
// rather than throwing.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { postMatchesShift } from './settings'
import { inferRound, inspectionDateForShift, phtMinuteOfDay } from './rounds'
import { effDateUtcRange, aggregateTiles, overallBand, type ComplianceCell, type ComplianceBand } from './compliance'
import { rowToDraft } from './load-form'
import { loadOpenFindingsCount, loadSubmissionFindings, type FindingRow } from './load-findings'
import type { QuestionDraft } from './form'
import type {
  InspectionAnswer, InspectionAssignment, InspectionQuadrantPost, InspectionRoundWindow,
  InspectionShift, InspectionSubmission, PoolPost,
} from './types'

/** Throw on a real query error so failures surface instead of rendering as empty data. */
function must<T>(res: { data: T; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`post-inspections audit: ${what} query failed: ${res.error.message}`)
  return res.data
}

export type ComplianceDashboard = {
  detachment: { id: string; name: string }
  targetPct: number
  enabled: boolean
  cells: ComplianceCell[]
  /** Round windows — with the request clock they decide which cells are due (isCellDue). */
  windows: InspectionRoundWindow[]
  flaggedCounts: { serious: number; warning: number }
  openFindings: number
}

/** RPC + config + flagged-answer counts for one detachment × period. */
export async function loadComplianceDashboard(
  detachmentId: string,
  from: string,
  to: string,
): Promise<ComplianceDashboard | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  // Flagged answers in the period: filed_at bounds that cover every effective
  // day in [from, to] — DS starts at 00:00 PHT of `from`, NS tails to noon
  // PHT after `to` (same bounds the RPC uses). This is a SUPERSET fetch only
  // (cheap DB-side filter + detachment scope) — a boundary-tail submission's
  // filed_at can fall inside these bounds while its EFFECTIVE day (recomputed
  // below) belongs to an adjacent period, so the real [from, to] membership
  // check happens in TS against `shift`, not the raw filed_at.
  const { gteUtc } = effDateUtcRange('DS', from)
  const { ltUtc } = effDateUtcRange('NS', to)
  const [detRes, cfgRes, rpcRes, flaggedRes, openFindings, windowsRes] = await Promise.all([
    (supabase as any).from('detachments').select('id, name').eq('id', detachmentId).maybeSingle(),
    (supabase as any).from('inspection_configs')
      .select('target_pct, enabled').eq('detachment_id', detachmentId).maybeSingle(),
    (supabase as any).rpc('get_inspection_compliance', {
      p_detachment_id: detachmentId, p_from: from, p_to: to,
    }),
    (supabase as any).from('inspection_answers')
      .select('flag_severity, inspection_submissions!inner(detachment_id, filed_at, shift)')
      .eq('flagged', true)
      .eq('inspection_submissions.detachment_id', detachmentId)
      .is('inspection_submissions.voided_at', null)
      .gte('inspection_submissions.filed_at', gteUtc)
      .lt('inspection_submissions.filed_at', ltUtc),
    loadOpenFindingsCount(detachmentId, from, to),
    (supabase as any).from('inspection_round_windows')
      .select('id, detachment_id, shift, round_no, start_time, end_time')
      .eq('detachment_id', detachmentId),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const detData = must<{ id: string; name: string } | null>(detRes, 'detachment')
  if (!detData) return null // strictly: detachment row absent (a clean query, not an error)
  const cfgData = must<{ target_pct: number; enabled: boolean } | null>(cfgRes, 'inspection config')
  const rpcData = must<ComplianceCell[] | null>(rpcRes, 'get_inspection_compliance')
  type FlaggedRow = {
    flag_severity: string | null
    inspection_submissions: { filed_at: string; shift: InspectionShift } | null
  }
  const flaggedRaw = must<FlaggedRow[] | null>(flaggedRes, 'flagged answers') ?? []
  // Recompute each row's effective day and keep only those actually inside
  // [from, to] — matches the RPC's own eff_date derivation (subs CTE).
  const flagged = flaggedRaw.filter((f) => {
    const sub = f.inspection_submissions
    if (!sub) return false
    const effDate = inspectionDateForShift(sub.shift, Date.parse(sub.filed_at))
    return effDate >= from && effDate <= to
  })
  return {
    detachment: detData,
    targetPct: cfgData?.target_pct ?? 90,
    enabled: cfgData?.enabled ?? false,
    cells: (rpcData ?? []) as ComplianceCell[],
    windows: must<InspectionRoundWindow[] | null>(windowsRes, 'round windows') ?? [],
    flaggedCounts: {
      serious: flagged.filter((f) => f.flag_severity === 'serious').length,
      warning: flagged.filter((f) => f.flag_severity === 'warning').length,
    },
    openFindings,
  }
}

export type CellSubmissionRow = {
  id: string
  postCode: string
  postName: string
  guardName: string | null
  filerName: string
  filedAt: string
  roundNo: number | null       // RECOMPUTED from filed_at (not the stored value)
  status: 'submitted' | 'amended'
  distanceM: number | null
  flaggedCount: number
  voided: boolean
}

/**
 * The submissions behind one matrix cell (assignment × effective day).
 * Covered posts re-derived with the same pure helper the portal uses;
 * round recomputed from the trigger-pinned filed_at.
 */
export async function loadCellSubmissions(
  detachmentId: string,
  assignmentId: string,
  day: string,
): Promise<CellSubmissionRow[]> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [aRes, postsRes, memberRes, windowsRes] = await Promise.all([
    (supabase as any).from('inspection_assignments').select('*').eq('id', assignmentId).maybeSingle(),
    (supabase as any).from('detachment_posts')
      .select('id, post_code, post_name, shift_filter, command_role, post_type, is_active, display_order')
      .eq('detachment_id', detachmentId),
    (supabase as any).from('inspection_quadrant_posts')
      .select('quadrant_id, post_id, inspection_quadrants!inner(detachment_id)')
      .eq('inspection_quadrants.detachment_id', detachmentId),
    (supabase as any).from('inspection_round_windows')
      .select('id, detachment_id, shift, round_no, start_time, end_time')
      .eq('detachment_id', detachmentId),
  ])
  const assignment = must<InspectionAssignment | null>(aRes, 'assignment')
  if (!assignment || assignment.detachment_id !== detachmentId) return []
  const posts = must<PoolPost[] | null>(postsRes, 'detachment posts') ?? []
  // Mirrors the `covered` CTE in
  // supabase/migrations/20260707130000_post_inspections_audit_core_fixes.sql
  // exactly: quadrant membership (covers_all OR quadrant_id in
  // assignment.quadrant_ids), shift_filter null/'BOTH'/matching shift,
  // excluding the supervisory post — deliberately WITHOUT filtering
  // is_active (history stays stable when a post is deactivated), unlike
  // coveredPostIds() in ./settings which the live portal intentionally
  // still filters by is_active.
  const memberPostIds = new Set(
    (must<InspectionQuadrantPost[] | null>(memberRes, 'quadrant membership') ?? [])
      .filter((m) => assignment.covers_all || assignment.quadrant_ids.includes(m.quadrant_id))
      .map((m) => m.post_id),
  )
  const covered = new Set(
    posts
      .filter((p) =>
        memberPostIds.has(p.id)
        && postMatchesShift(p.shift_filter, assignment.shift)
        && p.id !== assignment.supervisory_post_id,
      )
      .map((p) => p.id),
  )
  const windows = must<InspectionRoundWindow[] | null>(windowsRes, 'round windows') ?? []
  const { gteUtc, ltUtc } = effDateUtcRange(assignment.shift, day)
  const subsRes = await (supabase as any)
    .from('inspection_submissions')
    .select('id, post_id, post_name_snapshot, guard_name_snapshot, submitted_by, filed_at, status, distance_m, shift, voided_at')
    .eq('detachment_id', detachmentId)
    .eq('shift', assignment.shift)
    .gte('filed_at', gteUtc)
    .lt('filed_at', ltUtc)
    .order('filed_at', { ascending: true })
  const subs = must(subsRes, 'submissions')
  const rows = ((subs ?? []) as any[]).filter((s) => covered.has(s.post_id))
  if (rows.length === 0) return []

  const postById = new Map<string, { post_code: string; post_name: string }>(
    posts.map((p: any) => [p.id, p]),
  )
  const filerIds = [...new Set(rows.map((s) => s.submitted_by))] as string[]
  const submissionIds = rows.map((s) => s.id) as string[]
  const [profiles, flaggedRows] = await Promise.all([
    selectInChunks<{ id: string; full_name: string | null }>(filerIds, async (chunk) => {
      const res = await (supabase as any).from('profiles').select('id, full_name').in('id', chunk)
      return { data: must(res, 'profiles (filer names)') }
    }),
    // flagged=true stays server-side: applied on every chunk request, not filtered in JS.
    selectInChunks<{ submission_id: string }>(submissionIds, async (chunk) => {
      const res = await (supabase as any).from('inspection_answers').select('submission_id')
        .in('submission_id', chunk).eq('flagged', true)
      return { data: must(res, 'flagged answers (per submission)') }
    }),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const filerName = new Map(profiles.map((p) => [p.id, p.full_name ?? 'Unknown']))
  const flaggedCount = new Map<string, number>()
  for (const f of flaggedRows) flaggedCount.set(f.submission_id, (flaggedCount.get(f.submission_id) ?? 0) + 1)

  return rows.map((s) => {
    const ms = Date.parse(s.filed_at)
    return {
      id: s.id,
      // A deleted post won't be in postById; there's no post_code snapshot
      // column, so fall back to post_name_snapshot for BOTH code and name.
      postCode: postById.get(s.post_id)?.post_code ?? s.post_name_snapshot,
      postName: postById.get(s.post_id)?.post_name ?? s.post_name_snapshot,
      guardName: s.guard_name_snapshot,
      filerName: filerName.get(s.submitted_by) ?? 'Unknown',
      filedAt: s.filed_at,
      roundNo: inferRound(windows, s.shift as InspectionShift, phtMinuteOfDay(ms)),
      status: s.status,
      distanceM: s.distance_m,
      flaggedCount: flaggedCount.get(s.id) ?? 0,
      voided: s.voided_at !== null,
    }
  })
}

export type SubmissionDetail = {
  submission: InspectionSubmission
  questions: QuestionDraft[]
  answers: InspectionAnswer[]
  filerName: string
  effectiveDate: string        // recomputed from filed_at
  effectiveRound: number | null
  amendHistory: { createdAt: string; actorEmail: string | null; metadata: Record<string, unknown> }[]
  // The submission's detachment's posts, for the AmendDialog's post
  // reassignment picker. Includes inactive posts — a historical submission
  // may sit on a post that's since been deactivated; the UI labels those.
  posts: { id: string; post_code: string; post_name: string; shift_filter: 'DS' | 'NS' | 'BOTH' | null; is_active: boolean }[]
  findings: FindingRow[]
}

/** Full drawer detail: pinned-version questions + answers + amend audit. */
export async function loadSubmissionDetail(submissionId: string): Promise<SubmissionDetail | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const sRes = await (supabase as any)
    .from('inspection_submissions').select('*').eq('id', submissionId).maybeSingle()
  const s = must(sRes, 'submission')
  if (!s) return null // strictly: submission row absent (a clean query, not an error)
  const sub = s as InspectionSubmission
  // audit_log is service-role read (RLS is not admin-readable by default,
  // writer precedent in lib/audit-log.ts) — degrade to an empty history
  // rather than throw when the admin client isn't configured (dev envs), but
  // if the admin query itself errors, that's a real failure — throw.
  const auditPromise = hasAdminClient()
    ? (createAdminClient() as any).from('audit_log')
        .select('created_at, actor_email, metadata')
        .eq('action', AUDIT_ACTIONS.post_inspections.amend)
        .eq('resource_id', submissionId)
        .order('created_at', { ascending: false })
    : Promise.resolve({ data: [], error: null })
  const [qRes, aRes, pRes, wRes, postsRes, auditRes, findings] = await Promise.all([
    (supabase as any).from('inspection_questions')
      .select('*').eq('version_id', sub.template_version_id).order('sort_order'),
    (supabase as any).from('inspection_answers').select('*').eq('submission_id', submissionId),
    (supabase as any).from('profiles').select('full_name').eq('id', sub.submitted_by).maybeSingle(),
    (supabase as any).from('inspection_round_windows')
      .select('id, detachment_id, shift, round_no, start_time, end_time')
      .eq('detachment_id', sub.detachment_id),
    (supabase as any).from('detachment_posts')
      .select('id, post_code, post_name, shift_filter, is_active')
      .eq('detachment_id', sub.detachment_id)
      .order('display_order'),
    auditPromise,
    loadSubmissionFindings(submissionId),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const ms = Date.parse(sub.filed_at)
  return {
    submission: sub,
    questions: ((must(qRes, 'inspection questions') ?? []) as any[]).map(rowToDraft),
    answers: (must(aRes, 'inspection answers') ?? []) as InspectionAnswer[],
    filerName: must<{ full_name: string | null } | null>(pRes, 'filer profile')?.full_name ?? 'Unknown',
    effectiveDate: inspectionDateForShift(sub.shift, ms),
    effectiveRound: inferRound((must(wRes, 'round windows') ?? []) as InspectionRoundWindow[], sub.shift, phtMinuteOfDay(ms)),
    posts: (must(postsRes, 'detachment posts') ?? []) as SubmissionDetail['posts'],
    amendHistory: ((must(auditRes, 'amend audit history') ?? []) as any[]).map((r) => ({
      createdAt: r.created_at, actorEmail: r.actor_email, metadata: r.metadata ?? {},
    })),
    findings,
  }
}

export type DetachmentCardSummary = {
  overallPct: number | null
  band: ComplianceBand
  openFindings: number
}

/** Detachments-tab card chips: overall compliance + open-findings count per
 *  enabled detachment over [from, to]. Per-detachment RPC calls in parallel —
 *  bounded, because only enabled detachments with a published form are asked
 *  for (same per-det pattern as automation.ts). A failing detachment degrades
 *  to "no chip" so one bad RPC can't blank the whole tab. */
export async function loadDetachmentCardSummaries(
  detachmentIds: string[],
  from: string,
  to: string,
  nowMs: number,
): Promise<Record<string, DetachmentCardSummary>> {
  const supabase = await createClient()
  const out: Record<string, DetachmentCardSummary> = {}
  await Promise.all(detachmentIds.map(async (id) => {
    try {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const [rpcRes, openFindings, windowsRes] = await Promise.all([
        (supabase as any).rpc('get_inspection_compliance', { p_detachment_id: id, p_from: from, p_to: to }),
        loadOpenFindingsCount(id, from, to),
        (supabase as any).from('inspection_round_windows')
          .select('id, detachment_id, shift, round_no, start_time, end_time')
          .eq('detachment_id', id),
      ])
      /* eslint-enable @typescript-eslint/no-explicit-any */
      // Without the windows the due gate would silently fall back to nominal hours.
      if (rpcRes.error || windowsRes.error) return
      const tiles = aggregateTiles(
        (rpcRes.data ?? []) as ComplianceCell[],
        { nowMs, windows: (windowsRes.data ?? []) as InspectionRoundWindow[] },
      )
      out[id] = { overallPct: tiles.overallPct, band: overallBand(tiles), openFindings }
    } catch { /* degrade: no chip for this detachment */ }
  }))
  return out
}
