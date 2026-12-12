// Small presentational pieces shared by the Reconcile tabs: status pill, guards line, store-status badge.
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import Link from 'next/link'
import { statusPill, isTerminatedWithGuards } from '@/lib/mcdo-stores/reconcile-view'
import { needsSoundoffLookback, LAST_SOUNDOFF_WINDOW_DAYS, type GuardCoverage } from '@/lib/mcdo-stores/coverage'

export const STORES_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores'
/** The import page lists every ROG chart import (HistoryPanel); it has no anchor, so the link is to the page. */
export const IMPORT_HISTORY_HREF = `${STORES_HREF}/import`

const pillTone = {
  active: 'bg-green-50 text-green-700 border-green-200',
  terminated: 'bg-gray-100 text-gray-600 border-gray-300',
  other: 'bg-amber-50 text-amber-700 border-amber-200',
} as const

export function StatusPill({ status }: { status: string }) {
  const p = statusPill(status)
  return (
    <span title={p.detail} className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${pillTone[p.tone]}`}>{p.label}</span>
  )
}

/**
 * "N posted · M on shift now (as of h:mm AM)" (+ "Last sound-off <date>" when nobody is on shift) and the red
 * terminated-with-guards flag. A failed guard read shows "Guards unavailable" instead of any figure (never 0).
 */
export function GuardsLine({ status, coverage, asOf }: { status: string; coverage: GuardCoverage; asOf: string }) {
  if (coverage.unavailable) {
    return (
      <div className="mt-1 text-xs text-gray-500" data-testid="guards-line">Guards unavailable</div>
    )
  }
  const names = coverage.postedNames.length
    ? coverage.postedNames.join(', ') + (coverage.posted > coverage.postedNames.length ? `, +${coverage.posted - coverage.postedNames.length} more` : '')
    : undefined
  const showLast = coverage.onShift === 0 && needsSoundoffLookback(status, coverage)
  const p = statusPill(status)
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-600" data-testid="guards-line">
      <span title={names} className={coverage.posted === 0 ? 'text-red-700' : 'text-gray-800'}>
        <span className="font-semibold tabular-nums">{coverage.posted}</span> posted
      </span>
      <span className={coverage.onShift > 0 ? 'text-green-700' : 'text-gray-600'}>
        <span className="font-semibold tabular-nums">{coverage.onShift}</span> on shift now{' '}
        <span className="text-gray-500">(as of <PhtTime value={asOf} />)</span>
      </span>
      {showLast && (
        <span className="text-gray-500">
          {coverage.lastSoundoffDate
            ? <>Last sound-off <PhtDate ymd={coverage.lastSoundoffDate} /></>
            : <>No sound-off in {LAST_SOUNDOFF_WINDOW_DAYS} days</>}
        </span>
      )}
      {isTerminatedWithGuards(status, coverage) && (
        <span className="rounded border border-red-300 bg-red-50 px-1.5 py-0.5 font-medium text-red-700">
          {p.label} but {coverage.posted} guard{coverage.posted === 1 ? '' : 's'} still posted
        </span>
      )}
    </div>
  )
}

/** Open / closed in the ROG chart, with the PHT closing date. */
export function StoreStatus({ closedAt }: { closedAt: string | null }) {
  if (!closedAt) return <span className="rounded border border-green-200 bg-green-50 px-1.5 py-0.5 text-[10px] font-medium text-green-700">Open in ROG chart</span>
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
        Not in ROG chart since <PhtDate instant={closedAt} />
      </span>
      <Link href={IMPORT_HISTORY_HREF} className="text-[10px] text-blue-700 hover:underline">Import history</Link>
    </span>
  )
}

/** Plain-text twin of GuardsLine for a map popup. */
export function guardsText(status: string, c: GuardCoverage): string {
  if (c.unavailable) return 'Guards unavailable'
  const parts = [`${c.posted} posted`, `${c.onShift} on shift now`]
  if (c.onShift === 0 && needsSoundoffLookback(status, c)) {
    parts.push(c.lastSoundoffDate ? `Last sound-off ${c.lastSoundoffDate}` : `No sound-off in ${LAST_SOUNDOFF_WINDOW_DAYS} days`)
  }
  return parts.join(' · ')
}
