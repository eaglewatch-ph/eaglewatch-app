// app/dashboard/admin/manhour/dtr-divergence/page.tsx
// Drill-down report: dtr_entries cells whose status disagrees with the
// guard's underlying sound-off history (see lib/soundoff/divergence.ts for
// the precedence rules and lib/soundoff/divergence-load.ts for the query).
// RBAC is gated by the parent manhour layout.tsx (requireAdminSection) —
// this page does not add its own gate (matches crosscheck-trends /
// single-post-recon in this same section).

import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { loadDayoffDivergences, MAX_ROWS, type DayoffDivergenceRow } from '@/lib/soundoff/divergence-load'
import { formatWorkDatePht, type DivergenceKind } from '@/lib/soundoff/divergence'
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import { AnomalyListPagination } from '@/components/dashboard/anomalies/AnomalyListPagination'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { CONFLICT_LABEL, STATUS_LABEL, CSV_COLUMNS } from './csv'
import { exportDivergenceRows } from './export-actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'

export const metadata = { title: 'DTR Divergence' }


export const dynamic = 'force-dynamic'

const DAY_OPTIONS = [7, 14, 28, 56] as const
const DEFAULT_DAYS = 28
const MIN_DAYS = 7
const MAX_DAYS = 90
const PER_PAGE = 25

const CONFLICT_BADGE: Record<DivergenceKind, string> = {
  worked_but_dayoff_cell: 'bg-red-50 text-red-700 ring-1 ring-red-200',
  dayoff_but_present_cell: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200',
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—'
  return formatPhtTimeIso(iso)
}

function clampDays(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10)
  if (!Number.isFinite(n)) return DEFAULT_DAYS
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, n))
}

export default async function DtrDivergencePage({
  searchParams,
}: {
  searchParams?: Promise<{ days?: string; page?: string; per_page?: string }>
}) {
  const sp = (await searchParams) ?? {}
  const days = clampDays(sp.days)
  const page = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp.per_page ?? String(PER_PAGE), 10) || PER_PAGE)

  const supabase = await createClient()

  let rows: DayoffDivergenceRow[] = []
  let truncated = false
  let loadError = false
  try {
    const result = await loadDayoffDivergences(supabase, { days })
    rows = result.rows
    truncated = result.truncated
  } catch {
    loadError = true
  }

  const total = rows.length
  const pageRows = rows.slice((page - 1) * perPage, page * perPage)
  const dangerCount = rows.filter((r) => r.kind === 'worked_but_dayoff_cell').length
  const warnCount = rows.filter((r) => r.kind === 'dayoff_but_present_cell').length

  function daysHref(d: number): string {
    return `/dashboard/admin/manhour/dtr-divergence?days=${d}`
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <header className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900">
          <AlertTriangle className="h-6 w-6 text-amber-500" aria-hidden />
          DTR ↔ Sound-off divergence
        </h1>
        <p className="max-w-2xl text-sm text-gray-500">
          Dtr_entries cells whose status disagrees with the guard&apos;s underlying sound-offs — a
          worked shift marked day-off (payroll would short the guard), or a day-off marked present
          (the guard rested but something else says they worked). Cells an admin/SA already fixed
          by hand are excluded.
        </p>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Window" className="flex items-center gap-1 text-sm">
          <span className="mr-1 text-gray-500">Window:</span>
          {DAY_OPTIONS.map((d) => (
            <Link
              key={d}
              href={daysHref(d)}
              className={cn(
                'rounded-md px-2.5 py-1 font-medium transition inline-flex items-center',
                d === days
                  ? 'bg-indigo-600 text-white'
                  : 'border border-gray-300 text-gray-700 hover:bg-gray-50',
                TAP_MD,
              )}
            >
              {d}d
            </Link>
          ))}
        </nav>

        {total > 0 && (
          <ListExportMenu
            label="DTR ↔ Sound-off divergence"
            csv={{
              filename: `dtr-divergence-${days}d.csv`,
              // On-demand: the full row set is fetched on click, not serialized
              // into every page render (matches the biometrics audit sibling).
              fetchRows: exportDivergenceRows.bind(null, days),
              columns: CSV_COLUMNS,
            }}
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="text-gray-600">
          {total} conflict{total === 1 ? '' : 's'} in the trailing {days} days
        </span>
        {dangerCount > 0 && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-red-50 px-2.5 py-0.5 text-xs font-semibold text-red-700 ring-1 ring-red-200">
            {dangerCount} worked-but-marked-day-off
          </span>
        )}
        {warnCount > 0 && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-700 ring-1 ring-amber-200">
            {warnCount} day-off-but-marked-present
          </span>
        )}
      </div>

      {truncated && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
          Showing the first {MAX_ROWS.toLocaleString('en-US')} conflicts. Narrow the window to see a complete list.
        </div>
      )}

      {loadError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
          Could not load the divergence report. Please try again.
        </div>
      )}

      {!loadError && total === 0 && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-5 py-8 text-center">
          <p className="text-sm font-medium text-emerald-700">
            No conflicts in the trailing {days} days — all clear.
          </p>
        </div>
      )}

      {!loadError && total > 0 && (
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  <th className="px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">Guard</th>
                  <th className="px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">Detachment</th>
                  <th className="w-[130px] px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">Date</th>
                  <th className="w-[110px] px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">DTR status</th>
                  <th className="px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">Conflict</th>
                  <th className="w-[160px] px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500">Time in/out</th>
                  <th className="w-[90px] px-3 py-2.5 text-right text-[11px] font-semibold uppercase tracking-wider text-gray-500">Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pageRows.map((r) => (
                  <tr key={r.cellId} className="align-middle transition-colors hover:bg-gray-50">
                    <td className="px-3 py-2.5 font-medium text-gray-800">
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${r.guardId}`}
                        className={cn('text-blue-700 hover:underline inline-flex items-center', TAP_MD)}
                      >
                        {r.guardName}
                      </Link>
                    </td>
                    <td className="px-3 py-2.5 text-gray-700">{r.detachmentName ?? '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-gray-700">{formatWorkDatePht(r.workDate, true)}</td>
                    <td className="px-3 py-2.5 text-gray-700">{STATUS_LABEL[r.cellStatus] ?? r.cellStatus}</td>
                    <td className="px-3 py-2.5">
                      <span className={cn('inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold', CONFLICT_BADGE[r.kind])}>
                        {CONFLICT_LABEL[r.kind]}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-xs tabular-nums text-gray-700">
                      {fmtTime(r.timeIn)} – {fmtTime(r.timeOut)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right text-xs tabular-nums text-gray-700">
                      {r.hoursWorked != null ? r.hoursWorked.toFixed(1) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <AnomalyListPagination page={page} perPage={perPage} total={total} />
        </div>
      )}
    </div>
  )
}
