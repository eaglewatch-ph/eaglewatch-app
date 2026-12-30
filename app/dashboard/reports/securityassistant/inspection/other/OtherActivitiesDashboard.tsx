import { photoHref } from '@/lib/storage/media-href'
import Link from 'next/link'
import PageSizeSelect from '@/components/PageSizeSelect'
import { CATEGORY_LABEL, CATEGORY_COLOR, fmtDateTimeParts, fmtDate } from '@/lib/sa-other/format'
import { computeDurationMins, isOvernight } from '@/lib/sa-other/duration'
import CsvExportButton from './CsvExportButton'
import RowActions from './RowActions'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'

export type Row = {
  id: string
  created_at: string
  activity_date: string
  end_date: string
  category: string
  time_in: string
  time_out: string
  travel_time_mins: number | null
  time_spent_mins: number | null
  actual_time_spent_mins: number | null
  previous_activity_at: string | null
  detachment_id: string | null
  description: string | null
  findings: string | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  sa_id: string
  detachments: { name: string } | null
  employees: { full_name: string } | null
}

function durationMins(r: Row): number {
  if (r.time_spent_mins != null) return r.time_spent_mins
  return computeDurationMins(r)
}

function gapMinutes(currentIso: string, prevIso: string): number {
  return Math.round((Date.parse(currentIso) - Date.parse(prevIso)) / 60_000)
}

// "Form Delay" (actual_time_spent_mins) measures minutes between the user-
// entered Time Start and submission. It's a pre-filing tamper proxy — if
// it's much smaller than self-reported Spent, the SA likely hit Submit
// before completing the activity. Flag when delay < half of spent.
function isPreFiled(r: Row): boolean {
  if (r.actual_time_spent_mins == null || r.time_spent_mins == null) return false
  if (r.time_spent_mins <= 0) return false
  return r.actual_time_spent_mins < r.time_spent_mins / 2
}

const FORM_DELAY_TOOLTIP =
  'Minutes between user-entered Time Start and submission. Much lower than Spent suggests the SA filed the form before completing the activity.'

interface Props {
  records: Row[]
  isElevated: boolean
  isAdmin: boolean
  /** canOpenSoundoffInspection(roles): only SAs and the admin tier may file, so
   *  everyone else (a supervisor who is not an SA) gets no filing entry point. */
  canFile: boolean
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
  buildHref: (overrides: Record<string, string>) => string
}

export default function OtherActivitiesDashboard({
  records,
  isElevated,
  isAdmin,
  canFile,
  page,
  pageSize,
  totalCount,
  totalPages,
  buildHref,
}: Props) {
  const totalMins = records.reduce((s, r) => s + durationMins(r), 0)
  const totalHours = (totalMins / 60).toFixed(1)

  const byCategory = (() => {
    const map = new Map<string, number>()
    for (const r of records) map.set(r.category, (map.get(r.category) ?? 0) + 1)
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1])
  })()

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Showing" value={String(records.length)} sub={`of ${totalCount.toLocaleString()}`} color="bg-blue-50 border-blue-200 text-blue-900" />
        <StatCard label="Page hours" value={totalHours} color="bg-indigo-50 border-indigo-200 text-indigo-900" />
        <StatCard label="Top category" value={byCategory[0] ? (CATEGORY_LABEL[byCategory[0][0]] ?? byCategory[0][0]) : '—'} small color="bg-amber-50 border-amber-200 text-amber-900" />
        <StatCard label="With photo" value={String(records.filter((r) => !!r.photo_url).length)} color="bg-emerald-50 border-emerald-200 text-emerald-900" />
      </div>

      {byCategory.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {byCategory.map(([cat, count]) => (
            <span
              key={cat}
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border ${CATEGORY_COLOR[cat] ?? 'bg-gray-100 text-gray-800 border-gray-200'}`}
            >
              {CATEGORY_LABEL[cat] ?? cat}
              <span className="opacity-70">· {count}</span>
            </span>
          ))}
        </div>
      )}

      <div className="flex justify-end">
        <CsvExportButton records={records} />
      </div>

      {records.length === 0 ? (
        <div className="rounded-xl border border-gray-200 bg-white p-12 text-center space-y-2">
          <p className="text-sm font-medium text-gray-700">No activities to show</p>
          <p className="text-sm text-gray-500">
            {canFile ? 'Try adjusting the filters above, or' : 'Try adjusting the filters above.'}
          </p>
          {canFile && (
            <Link
              href="/dashboard/reports/securityassistant/inspection/other/new"
              className={`inline-flex items-center mt-1 text-sm text-blue-600 hover:underline ${TAP_ALWAYS}`}
            >
              + Log a new activity
            </Link>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-gray-200 bg-white">
          {/* No max-h / overflow on this wrapper — that would make `sticky
              top-0` on <thead> stick within the wrapper instead of the
              viewport. With page-level scrolling, the header now latches to
              the top of the viewport as the user scrolls down the page. */}
          <div className="overflow-x-auto overscroll-x-contain">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-20 text-white text-xs font-semibold uppercase tracking-widest" style={{ backgroundColor: '#0F172A' }}>
                <tr>
                  {isElevated && <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[80px]">SA</th>}
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[110px]">Date / Time Submitted</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[90px]">Category</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[60px]">Since Last</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[80px]">Date / Time</th>
                  <th colSpan={2} className="text-center px-3 pt-3 pb-1 border-b border-slate-600">Estimated</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[55px]" title={FORM_DELAY_TOOLTIP}>Form Delay</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[80px]">Detachment</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle min-w-[100px]">Description</th>
                  <th rowSpan={2} className="text-center px-3 py-3 align-middle">Action</th>
                </tr>
                <tr>
                  <th className="text-center px-3 pb-3 text-xs font-semibold uppercase tracking-widest">Travel</th>
                  <th className="text-center px-3 pb-3 text-xs font-semibold uppercase tracking-widest">Spent</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {records.map((r) => {
                  const photoLink = photoHref(r.photo_url)
                  return (
                  <tr key={r.id} className="hover:bg-gray-50">
                    {isElevated && (
                      <td className="px-3 py-3 text-gray-700 whitespace-nowrap font-medium">
                        {r.employees?.full_name ?? '—'}
                      </td>
                    )}
                    <td className="px-3 py-3 whitespace-nowrap text-xs">
                      {/* `TAP_MD`, not the page's usual `TAP_ALWAYS`: this is a control
                          inside a dense data row, so the floor is wanted at touch widths
                          and the density is wanted at pointer widths. Measured WebKit@390
                          (`e2e/tap-targets/density-exemption-probe.mjs`): the anchor goes
                          30 → 44px and the row with it; byte-identical at 1024, and the
                          table's scrollWidth does not move. The constant has to sit on the
                          ANCHOR — the same `TAP_MD` on the `<td>` measures 30px before and
                          after, because a min-height never reaches a table-cell (#1027). */}
                      <Link
                        href={`/dashboard/reports/securityassistant/inspection/other/${r.id}`}
                        className={`flex flex-col justify-center leading-tight text-blue-600 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded ${TAP_MD}`}
                      >
                        <span>{fmtDateTimeParts(r.created_at).date}</span>
                        <span className="tabular-nums">{fmtDateTimeParts(r.created_at).time}</span>
                      </Link>
                    </td>
                    <td className="px-3 py-3">
                      <span className={`inline-flex px-2.5 py-1 rounded-full text-xs font-medium border ${CATEGORY_COLOR[r.category] ?? 'bg-gray-100 text-gray-800 border-gray-200'}`}>
                        {CATEGORY_LABEL[r.category] ?? r.category}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-center tabular-nums text-gray-700 text-xs">
                      {r.previous_activity_at
                        ? `${gapMinutes(r.created_at, r.previous_activity_at)} min`
                        : '—'}
                    </td>
                    <td className="px-3 py-3 text-center whitespace-nowrap">
                      <p className="text-xs text-gray-500">{fmtDate(r.activity_date)}</p>
                      <p className="font-mono text-gray-700 tabular-nums">
                        {r.time_in.slice(0, 5)}–{r.time_out.slice(0, 5)}
                        {isOvernight(r) && <span className="ml-1 text-amber-600">+1d</span>}
                      </p>
                    </td>
                    <td className="px-3 py-3 text-center tabular-nums text-gray-700">{r.travel_time_mins ?? '—'}</td>
                    <td className="px-3 py-3 text-center tabular-nums text-gray-700">{r.time_spent_mins ?? durationMins(r)}</td>
                    <td
                      className={`px-3 py-3 text-center tabular-nums ${isPreFiled(r) ? 'bg-amber-50 text-amber-900 font-semibold' : 'text-gray-700'}`}
                      title={isPreFiled(r)
                        ? `Possible pre-filing — only ${r.actual_time_spent_mins} min elapsed between Time Start and submission, vs ${r.time_spent_mins} min of self-reported Spent.`
                        : FORM_DELAY_TOOLTIP}
                    >
                      {isPreFiled(r) && <span aria-hidden className="mr-1">⚠</span>}
                      {r.actual_time_spent_mins ?? '—'}
                    </td>
                    <td className="px-3 py-3 text-gray-700">{r.detachments?.name ?? '—'}</td>
                    <td className="px-3 py-3 text-gray-600 max-w-xs">
                      <p className="line-clamp-2">{r.description ?? '—'}</p>
                    </td>
                    <td className="px-3 py-3 text-center">
                      <div className="flex flex-col items-center gap-1">
                        {photoLink && (
                          // An in-flow FLEX CHILD of the stack above, so CSS blockifies it
                          // and the min-height binds — but a `display:block` anchor is
                          // TOP-aligned inside its 44px box (#1039), so it takes
                          // `flex items-center justify-center` to put the label back in the
                          // middle. Measured: label top 0.93 → 14.93px at 390, and the
                          // anchor is 33.14x15.98 at 1024 either way.
                          <a
                            href={photoLink}
                            target="_blank"
                            rel="noreferrer"
                            className={`flex items-center justify-center text-xs text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded ${TAP_MD}`}
                          >
                            Photo
                          </a>
                        )}
                        {isAdmin && <RowActions id={r.id} />}
                      </div>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between px-4 py-3 border-t border-gray-100 bg-white text-sm text-gray-600">
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500">Rows per page:</span>
              <PageSizeSelect value={pageSize} />
            </div>
            <div className="flex items-center gap-3">
              <span className="tabular-nums text-xs">
                {totalCount.toLocaleString()} total · Page {page} of {totalPages}
              </span>
              <Link
                href={buildHref({ page: String(Math.max(1, page - 1)) })}
                aria-disabled={page <= 1}
                className={`px-2 py-1 rounded border border-gray-200 text-xs hover:bg-gray-50 inline-flex items-center ${TAP_ALWAYS} ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`}
              >
                ← Prev
              </Link>
              <Link
                href={buildHref({ page: String(Math.min(totalPages, page + 1)) })}
                aria-disabled={page >= totalPages}
                className={`px-2 py-1 rounded border border-gray-200 text-xs hover:bg-gray-50 inline-flex items-center ${TAP_ALWAYS} ${page >= totalPages ? 'pointer-events-none opacity-40' : ''}`}
              >
                Next →
              </Link>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function StatCard({ label, value, sub, color, small }: { label: string; value: string; sub?: string; color: string; small?: boolean }) {
  return (
    <div className={`rounded-xl border px-4 py-3 ${color}`}>
      <p className={`${small ? 'text-sm' : 'text-2xl'} font-bold tabular-nums truncate`} title={value}>{value}</p>
      {sub && <p className="text-xs opacity-60 tabular-nums">{sub}</p>}
      <p className="text-xs font-medium mt-0.5 opacity-75">{label}</p>
    </div>
  )
}
