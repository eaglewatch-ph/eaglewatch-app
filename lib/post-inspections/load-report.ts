// lib/post-inspections/load-report.ts
//
// Server-only loader for the PR8 compliance-report PDF route. One data load
// for both variants: the compliance dashboard (existing RPC path) + every
// finding whose EFFECTIVE date falls in [from, to], unpaginated (capped).
//
// Effective-date note (locked decision — do not "fix"): the two findings
// queries mirror loadOpenFindingsCount (load-findings.ts) — submission-linked
// findings anchor on inspection_submissions.inspection_date, missed_round on
// details->>eff_date. The RPC derives eff_date from filed_at instead, so the
// two can disagree by a day near the NS noon pivot; matching the on-screen
// Open-findings tile wins over matching the matrix.

import { createClient } from '@/lib/supabase/server'
import { loadComplianceDashboard } from './load-compliance'
import {
  buildReportFindings,
  type AnchoredFindingRaw, type MissedFindingRaw, type ReportData,
} from './report'

/** Defensive cap per findings query — a real ANE period has dozens at most.
 *  When hit, the Document prints a truncation note (never a silent cap). */
export const REPORT_FINDINGS_CAP = 500

export async function loadReportData(
  detachmentId: string,
  from: string,
  to: string,
): Promise<ReportData | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  // The two findings sets are disjoint: missed_round always has a null
  // submission_id, so it can never appear in the inner-join query (same
  // reasoning as loadOpenFindingsCount).
  const [dashboard, anchoredRes, missedRes] = await Promise.all([
    loadComplianceDashboard(detachmentId, from, to),
    (supabase as any)
      .from('inspection_findings')
      .select('id, kind, severity, title, status, created_at, inspection_submissions!inner(inspection_date, shift, post_name_snapshot)')
      .eq('detachment_id', detachmentId)
      .gte('inspection_submissions.inspection_date', from)
      .lte('inspection_submissions.inspection_date', to)
      .order('created_at', { ascending: true })
      .limit(REPORT_FINDINGS_CAP),
    (supabase as any)
      .from('inspection_findings')
      .select('id, kind, severity, title, status, created_at, details')
      .eq('detachment_id', detachmentId)
      .eq('kind', 'missed_round')
      .gte('details->>eff_date', from)
      .lte('details->>eff_date', to)
      .order('created_at', { ascending: true })
      .limit(REPORT_FINDINGS_CAP),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  if (!dashboard) return null
  if (anchoredRes.error) throw new Error(`post-inspections report: anchored findings query failed: ${anchoredRes.error.message}`)
  if (missedRes.error) throw new Error(`post-inspections report: missed-round findings query failed: ${missedRes.error.message}`)
  const anchored = (anchoredRes.data ?? []) as AnchoredFindingRaw[]
  const missed = (missedRes.data ?? []) as MissedFindingRaw[]
  return {
    detachment: dashboard.detachment,
    targetPct: dashboard.targetPct,
    enabled: dashboard.enabled,
    cells: dashboard.cells,
    windows: dashboard.windows,
    openFindings: dashboard.openFindings,
    findings: buildReportFindings(anchored, missed, dashboard.cells),
    findingsTruncated: anchored.length >= REPORT_FINDINGS_CAP || missed.length >= REPORT_FINDINGS_CAP,
  }
}
