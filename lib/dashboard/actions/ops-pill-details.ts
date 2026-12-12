// lib/dashboard/actions/ops-pill-details.ts
// Drill-down lists for each Tier 7 ops pill. The pills themselves only
// carry counts; this action fetches the underlying rows so the dashboard
// can render a popover when the user clicks one. Server action so it
// re-runs with fresh auth + RLS context every click.
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { todayPHT, formatPhtTimeIso } from '@/lib/datetime/pht'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { formatLateAmount } from '@/lib/deployment-soundoff/pill'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getDcCoveredDetachmentIds } from '@/lib/detachments/supervised-ids'

export type OpsPillKey = 'cron' | 'idof-coverage' | 'dc-assignment' | 'orphan-sa' | 'arrival-awaiting' | 'arrival-overdue' | 'arrival-confirmed'

export type OpsPillDetailItem = {
  id: string
  primary: string          // headline text (e.g. detachment name, job name)
  secondary?: string       // hint text (e.g. last run, client name)
  href?: string            // deep link to act on this item
}

export type OpsPillDetails = {
  key: OpsPillKey
  title: string
  items: OpsPillDetailItem[]
  totalCount: number       // raw row count (items may be capped)
  viewAllHref?: string     // navigate to the full list page
  emptyMessage: string
}

const TOP_N = 10

type CronRunRow = {
  jobid: number | null
  jobname: string | null
  status: string | null
  return_message: string | null
  start_time: string | null
  end_time: string | null
  duration_ms: number | null
}

function isCronFailure(status: string | null): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'starting' || s === 'running') return false
  return true
}

export async function getOpsPillDetails(key: OpsPillKey): Promise<OpsPillDetails> {
  await requireAdmin()
  const supabase = await createClient()

  if (key === 'cron') {
    // Same RPC the main ops pill query uses, but here we filter to failures
    // and surface job name + return_message so admins can see what broke.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('get_cron_job_runs', { p_limit: 200 })
    if (error) throw new Error(`Cron details fetch failed: ${error.message}`)
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000
    const failures = ((data ?? []) as CronRunRow[])
      .filter(r => isCronFailure(r.status))
      .filter(r => r.start_time && new Date(r.start_time).getTime() >= cutoffMs)
      .sort((a, b) =>
        (b.start_time ?? '').localeCompare(a.start_time ?? ''),
      )
    return {
      key,
      title: 'Cron job failures (last 24h)',
      totalCount: failures.length,
      items: failures.slice(0, TOP_N).map((r, i) => ({
        id: `${r.jobid ?? 'na'}-${r.start_time ?? i}`,
        primary: r.jobname ?? `Job #${r.jobid ?? '?'}`,
        secondary: [
          r.start_time ? formatPhtTimeIso(r.start_time) : 'no start',
          r.status ?? 'unknown',
          r.return_message ? (r.return_message.length > 60
            ? r.return_message.slice(0, 60) + '…'
            : r.return_message) : null,
        ].filter(Boolean).join(' · '),
      })),
      viewAllHref: '/dashboard/admin/cron-health?status=failed',
      emptyMessage: 'No cron failures in the last 24 hours.',
    }
  }

  if (key === 'idof-coverage') {
    // Active detachments minus detachments whose IDOF ledger covers today.
    const today = todayPHT()
    type Det = { id: string; name: string; clients: { name: string } | null }
    type Idof = { detachment_id: string | null }
    const [detsResult, idofRows] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments')
        .select('id, name, status, client_id, clients!client_id(name)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES])
        .order('name'),
      // fetchAllRows pages past the 1000-row cap so the covered-today set is
      // complete for the set-diff below.
      fetchAllRows<Idof>(() => (supabase as any).from('idof_entries')
        .select('detachment_id')
        .lte('start_date', today)
        .or(`end_date.is.null,end_date.gte.${today}`)
        .order('id'),
      ).catch((e: any) => { throw new Error(`IDOF coverage details — idof failed: ${e?.message}`) }),
    ])
    if (detsResult.error) throw new Error(`IDOF coverage details — detachments failed: ${detsResult.error.message}`)

    const covered = new Set<string>()
    for (const r of idofRows) {
      if (r.detachment_id) covered.add(r.detachment_id)
    }
    const uncovered = ((detsResult.data ?? []) as Det[]).filter(d => !covered.has(d.id))
    return {
      key,
      title: 'Active detachments with no IDOF covering today',
      totalCount: uncovered.length,
      items: uncovered.slice(0, TOP_N).map(d => ({
        id: d.id,
        primary: d.name,
        secondary: d.clients?.name ?? '—',
        href: `/dashboard/admin/clients/detachments/${d.id}`,
      })),
      viewAllHref: '/dashboard/admin/ops/idof-uncovered',
      emptyMessage: 'Every active detachment has IDOF coverage today.',
    }
  }

  if (key === 'dc-assignment') {
    // Active detachments minus detachments with at least one active DC.
    // The DC-covered set (permanent-out DCs excluded) is shared with the
    // ops pill + the full dc-missing list so all three agree.
    const [detsResult, detsWithDc] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments')
        .select('id, name, status, client_id, clients!client_id(name)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES])
        .order('name'),
      getDcCoveredDetachmentIds(supabase),
    ])
    if (detsResult.error) throw new Error(`DC details — detachments failed: ${detsResult.error.message}`)

    type Det = { id: string; name: string; clients: { name: string } | null }
    const missing = ((detsResult.data ?? []) as Det[]).filter(d => !detsWithDc.has(d.id))
    return {
      key,
      title: 'Active detachments without a Detachment Commander',
      totalCount: missing.length,
      items: missing.slice(0, TOP_N).map(d => ({
        id: d.id,
        primary: d.name,
        secondary: d.clients?.name ?? '—',
        href: `/dashboard/admin/clients/detachments/${d.id}?tab=supervisors`,
      })),
      viewAllHref: '/dashboard/admin/ops/dc-missing',
      emptyMessage: 'Every active detachment has a DC assigned.',
    }
  }

  if (key === 'orphan-sa') {
    // sa_store_assignments rows whose store has detachment_id IS NULL.
    // Per CLAUDE.md invariant #11 these can't be auto-mirrored and need
    // their store's detachment link fixed manually.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('sa_store_assignments')
      .select(`
        id,
        stores!inner(id, name, detachment_id),
        employees!sa_id(full_name, guard_code)
      `)
      .is('stores.detachment_id', null)
      .limit(500)
    if (error) throw new Error(`Orphan SA details fetch failed: ${error.message}`)
    type Row = {
      id: string
      stores: { id: string; name: string | null; detachment_id: string | null } | null
      employees: { full_name: string | null; guard_code: string | null } | null
    }
    const rows = (data ?? []) as Row[]
    return {
      key,
      title: 'Orphan SA rows (store has no detachment link)',
      totalCount: rows.length,
      items: rows.slice(0, TOP_N).map(r => ({
        id: r.id,
        primary: r.stores?.name ?? '(unnamed store)',
        secondary: [
          r.employees?.full_name ?? 'no SA',
          r.employees?.guard_code ? `#${r.employees.guard_code}` : null,
        ].filter(Boolean).join(' · '),
        href: r.stores?.id
          ? `/dashboard/admin/master-lists/stores/${r.stores.id}`
          : undefined,
      })),
      viewAllHref: '/dashboard/admin/ops/orphan-sa',
      emptyMessage: 'No orphan SA rows.',
    }
  }

  if (key === 'arrival-awaiting') {
    // Guards whose arrival obligation (effective today) is pending (not yet
    // past their deadline). Most-urgent-first so the nearest deadlines surface.
    const today = todayPHT()
    const { rows, total } = await getArrivalObligations({
      detachmentIds: null,
      status: 'pending',
      dateFrom: today,
      dateTo: today,
      sort: 'urgency',
    })
    return {
      key,
      title: 'Guards awaiting arrival sound-off (today)',
      totalCount: total,
      items: rows.slice(0, TOP_N).map((r) => ({
        id: r.movementId,
        primary: r.guardName || r.guardCode || '(unnamed guard)',
        secondary: r.detachmentName ?? '—',
        href: `/dashboard/admin/deployment/guard-movement/${r.movementId}`,
      })),
      viewAllHref: '/dashboard/admin/deployment/arrival-soundoffs?status=pending',
      emptyMessage: 'No guards awaiting arrival sound-off today.',
    }
  }

  if (key === 'arrival-overdue') {
    // Guards whose arrival obligation (effective today) is past its deadline,
    // most-overdue-first. The reader self-gates on the kill-switch + per-
    // detachment flag, so this is a safe no-op list when the feature is dark.
    const today = todayPHT()
    const { rows, total } = await getArrivalObligations({
      detachmentIds: null,
      status: 'overdue',
      dateFrom: today,
      dateTo: today,
      sort: 'urgency',
    })
    const now = Date.now()
    return {
      key,
      title: 'Guards overdue to sound off arrival (today)',
      totalCount: total,
      items: rows.slice(0, TOP_N).map((r) => {
        const minOverdue = Math.max(0, Math.round((now - new Date(r.status.deadline).getTime()) / 60000))
        const overdueStr = formatLateAmount(minOverdue).replace(/^\+/, '')
        return {
          id: r.movementId,
          primary: r.guardName || r.guardCode || '(unnamed guard)',
          secondary: [
            r.detachmentName ?? '—',
            overdueStr ? `overdue ${overdueStr}` : null,
          ].filter(Boolean).join(' · '),
          href: `/dashboard/admin/deployment/guard-movement/${r.movementId}`,
        }
      }),
      viewAllHref: '/dashboard/admin/deployment/arrival-soundoffs?status=overdue',
      emptyMessage: 'No guards are overdue to sound off right now.',
    }
  }

  if (key === 'arrival-confirmed') {
    // Guards who have already confirmed arrival today (satisfied obligation).
    const today = todayPHT()
    const { rows, total } = await getArrivalObligations({
      detachmentIds: null,
      status: 'confirmed',
      dateFrom: today,
      dateTo: today,
      sort: 'recent',
    })
    return {
      key,
      title: 'Guards confirmed arrived (today)',
      totalCount: total,
      items: rows.slice(0, TOP_N).map((r) => ({
        id: r.movementId,
        primary: r.guardName || r.guardCode || '(unnamed guard)',
        secondary: r.detachmentName ?? '—',
        href: `/dashboard/admin/deployment/guard-movement/${r.movementId}`,
      })),
      viewAllHref: '/dashboard/admin/deployment/arrival-soundoffs?status=confirmed',
      emptyMessage: 'No confirmed arrivals yet today.',
    }
  }

  // Exhaustiveness: TypeScript should already prevent this.
  const _exhaustive: never = key
  throw new Error(`Unknown ops pill key: ${String(_exhaustive)}`)
}
