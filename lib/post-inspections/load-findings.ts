// lib/post-inspections/load-findings.ts
//
// Server-only readers for the findings worklist + drawer + open-count tile.
// Runs as the user (RLS applies: is_admin OR is_inspection_supervisor). The
// worklist/tile are admin surfaces (page + action gate before calling).

import { createClient } from '@/lib/supabase/server'
import type { FindingKind, FindingSeverity } from './findings'
import { getIasLinksForFindings, type IasLinkRef } from './ias-links'

export type FindingStatus = 'open' | 'reviewed' | 'resolved'

export type FindingRow = {
  id: string
  detachmentId: string
  detachmentName: string
  submissionId: string | null
  kind: FindingKind
  severity: FindingSeverity
  title: string
  status: FindingStatus
  createdAt: string
  resolutionNote: string | null
  /** Linked discipline case, derived from ias_records — null when not escalated. */
  ias: IasLinkRef | null
}

export type FindingFilters = {
  detachmentId?: string | null
  status?: FindingStatus | 'all'
  severity?: FindingSeverity | null
  kind?: FindingKind | null
  page?: number
  pageSize?: number
}

export type FindingsPage = { rows: FindingRow[]; total: number; page: number; pageSize: number }

const DEFAULT_PAGE_SIZE = 25

/** Shape raw `inspection_findings` rows into `FindingRow`s, attaching each
 *  row's linked IAS case (if any). Shared by `loadFindings` and
 *  `loadSubmissionFindings` so the field list + link-attach step live once. */
/* eslint-disable @typescript-eslint/no-explicit-any */
async function mapFindingRows(supabase: any, data: any[] | null): Promise<FindingRow[]> {
  const base = ((data ?? []) as any[]).map((r) => ({
    id: r.id, detachmentId: r.detachment_id, detachmentName: r.detachments?.name ?? 'Unknown',
    submissionId: r.submission_id, kind: r.kind, severity: r.severity, title: r.title,
    status: r.status, createdAt: r.created_at, resolutionNote: r.resolution_note,
  }))
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const links = await getIasLinksForFindings(supabase, base.map((r) => r.id))
  return base.map((r) => ({ ...r, ias: links.get(r.id) ?? null }))
}

export async function loadFindings(filters: FindingFilters): Promise<FindingsPage> {
  const supabase = await createClient()
  const page = Math.max(1, filters.page ?? 1)
  const pageSize = filters.pageSize ?? DEFAULT_PAGE_SIZE
  const status = filters.status ?? 'open'
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let q = (supabase as any)
    .from('inspection_findings')
    .select('id, detachment_id, submission_id, kind, severity, title, status, created_at, resolution_note, detachments!inner(name)', { count: 'exact' })
    .order('severity', { ascending: true }) // 'serious' < 'warning' alphabetically → serious first
    .order('created_at', { ascending: false })
  if (filters.detachmentId) q = q.eq('detachment_id', filters.detachmentId)
  if (status !== 'all') q = q.eq('status', status)
  if (filters.severity) q = q.eq('severity', filters.severity)
  if (filters.kind) q = q.eq('kind', filters.kind)
  q = q.range((page - 1) * pageSize, page * pageSize - 1)
  const { data, count, error } = await q
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (error) throw new Error(`post-inspections findings query failed: ${error.message}`)
  const rows = await mapFindingRows(supabase, data)
  return { rows, total: count ?? rows.length, page, pageSize }
}

/** Open findings in [from,to]: submission-anchored findings (by the submission's
 *  effective day) PLUS missed_round findings (no submission — anchored by their
 *  stored `details.eff_date`). Counted in two queries and summed; the two sets
 *  are disjoint (missed_round always has a null submission, so it never appears
 *  in the inner-join count). */
export async function loadOpenFindingsCount(detachmentId: string, from: string, to: string): Promise<number> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [anchored, missed] = await Promise.all([
    (supabase as any)
      .from('inspection_findings')
      .select('id, inspection_submissions!inner(inspection_date)', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .eq('status', 'open')
      .gte('inspection_submissions.inspection_date', from)
      .lte('inspection_submissions.inspection_date', to),
    (supabase as any)
      .from('inspection_findings')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .eq('status', 'open')
      .eq('kind', 'missed_round')
      .gte('details->>eff_date', from)
      .lte('details->>eff_date', to),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return (anchored.count ?? 0) + (missed.count ?? 0)
}

/** Findings for the submission drawer (all statuses). */
export async function loadSubmissionFindings(submissionId: string): Promise<FindingRow[]> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const { data, error } = await (supabase as any)
    .from('inspection_findings')
    .select('id, detachment_id, submission_id, kind, severity, title, status, created_at, resolution_note, detachments!inner(name)')
    .eq('submission_id', submissionId)
    .order('severity', { ascending: true }).order('created_at', { ascending: false })
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (error) throw new Error(`post-inspections submission findings failed: ${error.message}`)
  return mapFindingRows(supabase, data)
}
