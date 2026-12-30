'use client'
// app/dashboard/admin/manhour/dmc/DmcListClient.tsx

import { useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { documentCode } from '@/lib/dmc/period'
import type { DmcPeriodType } from '@/lib/dmc/types'
import { generateClientBundle, getDmcSignedUrl } from './actions'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { shareOrDownload } from '@/lib/share-or-download'
import { MetricHint } from '@/components/ui/MetricHint'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

export type DmcClientRow = {
  id: string
  name: string
  signature_mode: 'paper' | 'digital' | 'both'
}

export type DmcDocRow = {
  id: string
  detachment_id: string
  client_id: string
  period_code: string
  period_type: DmcPeriodType
  period_start: string
  period_end: string
  detachment_name: string
  client_name: string
  signed_at: string | null
  sign_method: 'paper' | 'digital' | null
  state: 'unsigned' | 'signed_paper' | 'signed_digital' | 'signed_stale'
  pdf_path: string | null
  drift_state: 'in_sync' | 'drifted' | 'not_verifiable' | null
  drift_checked_at: string | null
  drift_total_delta: number | null
  drift_guard_days: number | null
  drift_added: number | null
  drift_removed: number | null
}

const STATE_BADGE: Record<DmcDocRow['state'], { label: string; classes: string }> = {
  unsigned:       { label: 'Unsigned',       classes: 'bg-amber-100 text-amber-800 border-amber-200' },
  signed_paper:   { label: 'Signed (paper)', classes: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  signed_digital: { label: 'Signed (digital)', classes: 'bg-green-100 text-green-800 border-green-200' },
  signed_stale:   { label: 'Signed — stale', classes: 'bg-rose-100 text-rose-800 border-rose-200' },
}

const TYPE_LABEL: Record<DmcPeriodType, string> = {
  payroll: 'Payroll',
  billing: 'Billing',
  beyond_12h: '>12h supp.',
}

function DmcOpenPdfButton({ path }: { path: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <button
        type="button"
        disabled={busy}
        aria-busy={busy}
        onClick={async () => {
          setBusy(true)
          setError(null)
          const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
          try {
            const res = await getDmcSignedUrl(path)
            setBusy(false)
            if (res.ok) {
              tab.show(res.url, 'Could not open the PDF. Try again.', 'file')
            } else {
              setError(res.error)
            }
          } finally {
            tab.cancel()
            setBusy(false)
          }
        }}
        className={cn('text-xs text-blue-600 hover:underline disabled:opacity-60', TAP_MD)}
      >
        {busy ? 'Opening…' : 'Open PDF'}
      </button>
      {error && <span className="block text-[10px] text-rose-600 mt-0.5">{error}</span>}
    </>
  )
}

function StateBadge({ state }: { state: DmcDocRow['state'] }) {
  const { label, classes } = STATE_BADGE[state]
  return (
    <span className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full border ${classes}`}>
      {label}
    </span>
  )
}

const DRIFT_BADGE: Record<'in_sync' | 'drifted' | 'not_verifiable', string> = {
  // Solid, not another pastel outline: `signed_stale` already owns rose, and
  // two rose outline pills side by side read as one condition.
  drifted:        'bg-red-600 text-white border-red-700',
  in_sync:        'bg-zinc-50 text-zinc-600 border-zinc-200',
  not_verifiable: 'bg-zinc-100 text-zinc-700 border-zinc-300',
}

/** Result of the nightly sweep. Only signed charts are swept, so an unsigned
 *  row renders nothing at all rather than a misleading "In sync". */
function DriftBadge({ doc }: { doc: DmcDocRow }) {
  if (!doc.drift_state || !doc.drift_checked_at) return null

  const checked = formatPhtDateTime(new Date(doc.drift_checked_at), 'monthDay')

  let label: string
  if (doc.drift_state === 'in_sync') label = 'In sync'
  else if (doc.drift_state === 'not_verifiable') label = 'Not verifiable'
  else {
    const d = doc.drift_total_delta ?? 0
    const parts = [`Drift ${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d).toFixed(1)} hrs`]
    // Omitted when zero so an added/removed-only chart doesn't read "· 0 guard-days".
    if (doc.drift_guard_days) parts.push(`${doc.drift_guard_days} guard-days`)
    label = parts.join(' · ')
  }

  return (
    <span
      title={`Checked ${checked} PHT`}
      className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded-full border ${DRIFT_BADGE[doc.drift_state]}`}
    >
      {label}
    </span>
  )
}

/** One hero stat above the filters. Extracted out of the inline `.map()` the
 *  strip used to be so each tile can carry its own ⓘ definition — the four
 *  DMC states are exactly the kind of metric whose exclusions are invisible
 *  from the label alone (a "Signed" doc whose period is still open is filed
 *  under "Stale signed", not here). */
function HeroStat({ label, value, cls, hint }: {
  label: string
  value: number
  cls: string
  hint: string[]
}) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-3">
      <div className={`text-2xl font-bold ${cls}`}>{value}</div>
      {/* The trigger flows inside the label's own text run — these labels can
          wrap, and a flex sibling would pin the ⓘ to the wrong line. */}
      <div className="text-xs text-zinc-500 mt-0.5">
        {label}
        <MetricHint label={label} paragraphs={hint} />
      </div>
    </div>
  )
}

const HERO_STATS: Array<{
  label: string
  key: 'total' | 'unsigned' | 'signed' | 'stale' | 'drifted'
  cls: string
  hint: string[]
}> = [
  {
    label: 'Total docs',
    key: 'total',
    cls: 'text-zinc-900',
    hint: [
      'Signed and unsigned DMCs matching the filters above. Voided documents are left out.',
      'The page loads the 200 most recent only, so for a large client this can be a floor rather than a true total — narrow the filters to be sure.',
    ],
  },
  {
    label: 'Unsigned',
    key: 'unsigned',
    cls: 'text-amber-700',
    hint: [
      'DMCs with no signature on file yet.',
      'This includes documents whose PDF has not been generated at all, so it means “not finished” as much as “waiting for a signature”.',
    ],
  },
  {
    label: 'Signed',
    key: 'signed',
    cls: 'text-emerald-700',
    hint: [
      'DMCs that are signed and whose payroll period has since closed — the settled case, because the timekeeping behind them can no longer change. Paper and digital signatures both count.',
      'Signed documents whose period is still open are not in here; they are counted as Stale signed.',
    ],
  },
  {
    label: 'Stale signed',
    key: 'stale',
    cls: 'text-rose-700',
    hint: [
      'DMCs that are signed but whose payroll period is still open (or can’t be matched to a period).',
      'The DTR behind them can still be edited, so the hours the signature vouches for may yet move. These become “Signed” on their own once the period closes — but they’re worth a re-check before it does.',
    ],
  },
  {
    label: 'Drifted',
    key: 'drifted',
    cls: 'text-red-700',
    hint: [
      'Signed DMCs that no longer match the timekeeping behind them, as of the nightly 4:20 AM check.',
      'Only signed, non-voided charts are checked at all — an unsigned chart can never appear here, however wrong its numbers are. A chart can be drifted with a zero-hour difference when a shift moved between two days, or from day to night.',
    ],
  },
]

export function DmcListClient({
  docs,
  clients,
  canWrite,
  currentFilters,
}: {
  docs: DmcDocRow[]
  clients: DmcClientRow[]
  canWrite: boolean
  currentFilters: { client?: string; period?: string; det?: string }
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')

  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const [, startTransition] = useTransition()
  const [bundlePending, setBundlePending] = useState(false)
  const [bundleError, setBundleError] = useState<string | null>(null)

  const update = (key: string, value: string | null) => {
    writeParams((next) => {
      if (value === null || value === '') next.delete(key)
      else next.set(key, value)
    })
  }

  const clientFilter = params.get('client') ?? ''
  const periodFilter = params.get('period') ?? ''
  const detFilter = params.get('det') ?? ''

  // Bundle — enabled only when both client + period are set
  const bundleReady = !!(clientFilter && periodFilter)
  const selectedClientName = clients.find(c => c.id === clientFilter)?.name ?? ''

  const handleBundle = () => {
    if (!bundleReady) return
    setBundleError(null)
    startTransition(async () => {
      setBundlePending(true)
      const res = await generateClientBundle({ clientId: clientFilter, periodCode: periodFilter })
      setBundlePending(false)
      if (!res.ok) { setBundleError(res.error); return }
      const bytes = Uint8Array.from(atob(res.base64), c => c.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'application/pdf' })
      const filename = `DMC-Bundle-${selectedClientName.replace(/\s+/g, '-')}-${periodFilter}.pdf`
      await shareOrDownload({ blob, filename, title: filename })
    })
  }

  // Group docs by (detachment_id, period_code) for navigation — link to work surface
  const navTo = (detachmentId: string, periodCode: string) =>
    `/dashboard/admin/manhour/dmc/${detachmentId}/${periodCode}`

  // Summary counts
  const totalDocs = docs.length
  const signedCount = docs.filter(d => d.state === 'signed_paper' || d.state === 'signed_digital').length
  const unsignedCount = docs.filter(d => d.state === 'unsigned').length
  const staleCount = docs.filter(d => d.state === 'signed_stale').length
  const driftedCount = docs.filter(d => d.drift_state === 'drifted').length

  return (
    <div className="space-y-4">
      {/* Hero stats */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {HERO_STATS.map(({ label, key, cls, hint }) => (
          <HeroStat
            key={label}
            label={label}
            value={{ total: totalDocs, unsigned: unsignedCount, signed: signedCount, stale: staleCount, drifted: driftedCount }[key]}
            cls={cls}
            hint={hint}
          />
        ))}
      </div>

      {/* Filters */}
      <section className="rounded-lg border border-zinc-200 bg-white p-4 space-y-3">
        <div className="flex flex-wrap gap-4 items-center">
          {/* Client filter */}
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium text-zinc-700">Client:</label>
            <select
              value={clientFilter}
              onChange={(e) => update('client', e.target.value || null)}
              className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-sm', TAP_SELECT_MD)}
            >
              <option value="">All clients</option>
              {clients.map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>

          {/* Period filter */}
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium text-zinc-700">Period:</label>
            <input
              type="text"
              placeholder="e.g. 2026-05-A"
              value={periodFilter}
              onChange={(e) => update('period', e.target.value || null)}
              className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-sm w-32', TAP_MD)}
            />
          </div>

          {/* Detachment search */}
          <div className="flex items-center gap-2">
            <label className="text-sm font-medium text-zinc-700">Detachment ID:</label>
            <input
              type="text"
              placeholder="UUID"
              value={detFilter}
              onChange={(e) => update('det', e.target.value || null)}
              className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-sm w-48 font-mono text-base md:text-xs', TAP_MD)}
            />
          </div>

          {/* Clear — every key this page reads (page.tsx's `searchParams` type
              is client/period/det). */}
          {(clientFilter || periodFilter || detFilter) && (
            <button
              type="button"
              onClick={() => writeParams((next) => {
                next.delete('client')
                next.delete('period')
                next.delete('det')
              })}
              className={cn('text-xs text-zinc-500 hover:text-zinc-800 underline', TAP_MD)}
            >
              Clear filters
            </button>
          )}
        </div>
      </section>

      {/* Generate bundle */}
      {canWrite && (
        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={handleBundle}
            disabled={bundlePending || !bundleReady}
            title={
              !clientFilter && !periodFilter
                ? 'Pick a client + period to bundle'
                : !clientFilter
                  ? 'Pick a client to bundle'
                  : !periodFilter
                    ? 'Pick a period to bundle'
                    : undefined
            }
            className={cn(
              'text-sm px-3 py-1.5 rounded border',
              bundleReady
                ? 'border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100'
                : 'border-zinc-300 text-zinc-400 cursor-not-allowed bg-zinc-50',
              'disabled:opacity-60',
              TAP_MD,
            )}
          >
            {bundlePending ? 'Generating…' : 'Generate client bundle PDF'}
          </button>
          {!bundleReady && (
            <span className="text-[11px] text-zinc-400">Pick a client + period to enable</span>
          )}
          {bundleError && (
            <span className="text-xs text-rose-700">{bundleError}</span>
          )}
        </div>
      )}

      {/* Table */}
      <div className="overflow-auto overscroll-contain rounded-lg border border-zinc-200 bg-white max-h-[75dvh]">
        <table className="w-full text-sm">
          <thead className="bg-zinc-50 sticky top-0 z-10 [&_th]:bg-zinc-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
            <tr className="text-left text-xs uppercase tracking-wide text-zinc-600">
              <th className={`px-3 ${padY}`}>Client</th>
              <th className={`px-3 ${padY}`}>Detachment</th>
              <th className={`px-3 ${padY}`}>Period</th>
              <th className={`px-3 ${padY}`}>Type</th>
              <th className={`px-3 ${padY}`}>State</th>
              <th className={`px-3 ${padY}`}>Signed at</th>
              <th className={`px-3 ${padY}`}>PDF</th>
              <th className={`px-3 ${padY}`}></th>
            </tr>
          </thead>
          <tbody>
            {docs.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-12 text-center text-sm text-zinc-500">
                  {clientFilter || periodFilter || detFilter
                    ? 'No documents match the current filters.'
                    : 'No DMC documents generated yet. Enable DMC on a client to get started.'}
                </td>
              </tr>
            ) : docs.map(doc => (
              <tr
                key={doc.id}
                className="border-t border-zinc-200 hover:bg-zinc-50 transition-colors"
              >
                <td className={`px-3 ${padY}`}>
                  <div className="font-medium text-zinc-900 text-sm">{doc.client_name}</div>
                </td>
                <td className={`px-3 ${padY}`}>
                  <div className="text-sm text-zinc-800">{doc.detachment_name}</div>
                </td>
                <td className={`px-3 ${padY}`}>
                  <code className="text-xs font-mono text-zinc-700">
                    {documentCode(doc.period_code, doc.period_type)}
                  </code>
                  <div className="text-[10px] text-zinc-400 mt-0.5">
                    {doc.period_start} – {doc.period_end}
                  </div>
                </td>
                <td className={`px-3 ${padY}`}>
                  <span className="text-xs text-zinc-600">{TYPE_LABEL[doc.period_type]}</span>
                </td>
                <td className={`px-3 ${padY}`}>
                  <div className="flex flex-wrap items-center gap-1">
                    <StateBadge state={doc.state} />
                    <DriftBadge doc={doc} />
                  </div>
                </td>
                <td className={`px-3 ${padY} text-xs text-zinc-500`}>
                  {doc.signed_at
                    ? new Date(doc.signed_at).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
                    : '—'}
                </td>
                <td className={`px-3 ${padY}`}>
                  {doc.pdf_path ? (
                    <DmcOpenPdfButton path={doc.pdf_path} />
                  ) : (
                    <span className="text-xs text-zinc-400">—</span>
                  )}
                </td>
                <td className={`px-3 ${padY} text-right`}>
                  <a
                    href={navTo(doc.detachment_id, doc.period_code)}
                    className={cn(
                      'text-xs text-zinc-600 hover:text-zinc-900 underline whitespace-nowrap inline-flex items-center',
                      TAP_MD,
                    )}
                  >
                    Open →
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {docs.length >= 200 && (
        <p className="text-xs text-zinc-500 text-right">
          Showing first 200 results. Use filters to narrow down.
        </p>
      )}
    </div>
  )
}
