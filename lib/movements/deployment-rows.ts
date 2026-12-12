// lib/movements/deployment-rows.ts
//
// Server-side shared loader for the deployment drill-down: ALL deployed
// assignment-order rows in a window, flattened to DeploymentRow. Mirrors the
// WHERE clause of daily_deployment_counts / deployment_distinct_guards
// (supabase/migrations/20260603120000_daily_deployment_counts_rpc.sql)
// EXACTLY — same review_status/movement_type/effective_date/detachment
// filters — so row-derived numbers match what those RPCs would report.
//
// Pages through PostgREST's 1000-row cap (fetchAllRows pattern) with a hard
// ceiling: past DEPLOYMENT_ROWS_CEILING (≈4+ years of data at 2026 volume)
// we stop and flag `truncated` so callers surface a banner instead of
// silently under-counting.

import type { DeploymentRow } from '@/lib/movements/deployment-drilldown'

export const DEPLOYMENT_ROWS_CEILING = 10_000
const PAGE_SIZE = 1000

type RawRow = {
  id: string
  guard_id: string
  prior_status: string | null
  prior_detachment_id: string | null
  detachment_id: string | null
  effective_date: string
  employees: { full_name: string | null; guard_code: string | null } | Array<{ full_name: string | null; guard_code: string | null }> | null
  to_det: { name: string | null } | Array<{ name: string | null }> | null
  prior_det: { name: string | null } | Array<{ name: string | null }> | null
}

function one<T>(v: T | T[] | null): T | null {
  return Array.isArray(v) ? (v[0] ?? null) : v
}

export async function fetchDeploymentRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { from: string; to: string; det?: string | null },
): Promise<{ rows: DeploymentRow[]; truncated: boolean }> {
  const build = () => {
    let q = supabase
      .from('guard_movement_reports')
      .select(
        'id, guard_id, prior_status, prior_detachment_id, detachment_id, effective_date, ' +
        'employees!guard_id(full_name, guard_code), ' +
        // gmr has TWO detachment FKs — explicit disambiguation required
        // (CLAUDE.md hard rule), aliased so both names come back.
        'to_det:detachments!detachment_id(name), ' +
        'prior_det:detachments!prior_detachment_id(name)',
      )
      .eq('review_status', 'deployed')
      .eq('movement_type', 'assignment_order')
      .gte('effective_date', opts.from)
      .lte('effective_date', opts.to)
      .order('effective_date', { ascending: false })
      .order('id', { ascending: false }) // deterministic paging tiebreak
    if (opts.det) q = q.eq('detachment_id', opts.det)
    return q
  }

  const raw: RawRow[] = []
  let truncated = false
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1)
    if (error) throw error
    const batch = (data ?? []) as RawRow[]
    raw.push(...batch)
    if (raw.length >= DEPLOYMENT_ROWS_CEILING) {
      raw.length = DEPLOYMENT_ROWS_CEILING
      // Lookahead: one extra row tells us whether data was actually dropped
      // (ceiling is a multiple of PAGE_SIZE, so a full final batch alone
      // can't distinguish "exactly at ceiling" from "more remain").
      const probe = await build().range(DEPLOYMENT_ROWS_CEILING, DEPLOYMENT_ROWS_CEILING)
      if (probe.error) throw probe.error
      truncated = ((probe.data ?? []) as RawRow[]).length > 0
      break
    }
    if (batch.length < PAGE_SIZE) break
  }

  const rows: DeploymentRow[] = raw.map((r) => {
    const emp = one(r.employees)
    return {
      id: r.id,
      guardId: r.guard_id,
      guardName: emp?.full_name ?? null,
      guardCode: emp?.guard_code ?? null,
      priorStatus: r.prior_status,
      priorDetachmentId: r.prior_detachment_id,
      priorDetachmentName: one(r.prior_det)?.name ?? null,
      detachmentId: r.detachment_id,
      detachmentName: one(r.to_det)?.name ?? null,
      effectiveDate: r.effective_date,
    }
  })
  return { rows, truncated }
}
