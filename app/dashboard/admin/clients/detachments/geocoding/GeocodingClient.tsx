'use client'

import { useId, useState, useTransition } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import type { GeocodingPageData, GeocodingRow, GeocodingSiteResult } from './geocoding-data'
import {
  runBatchGeocode, runSingleGeocode, confirmPlacesSuggestion, setDetachmentLocationFromMapsLink,
} from '../geocode-actions'
import type { LowConfidenceSuggestion } from '@/lib/detachments/geocode-batch'
import type { GeocodeScope } from '../geocode-scope'
import { buildPlacesQuery } from '@/lib/detachments/geocode-query'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Panel } from '@/components/ui/panel'
import { formatCoords } from '@/lib/dashboard/wrongly-pinned'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

// "X via Places · Y via address · Z manual" — only the non-zero parts.
function sourceBreakdown(s: { places: number; google: number; manual: number }): string {
  const parts: string[] = []
  if (s.places) parts.push(`${s.places} via Places`)
  if (s.google) parts.push(`${s.google} via address`)
  if (s.manual) parts.push(`${s.manual} manual`)
  return parts.join(' · ')
}

// When every lookup in scope returned nothing, that's almost always the Google
// key (not enabled / restricted / billing) — not the data. Call it out loudly,
// and note that existing pins were preserved (the batch never blanks them).
function failureHint(
  report: { total: number; counts: { rooftop: number; range: number; approximate: number } },
  keptExisting: number,
): string {
  const resolved = report.counts.rooftop + report.counts.range + report.counts.approximate
  if (report.total > 0 && resolved === 0) {
    return ` ⚠️ Every lookup failed — almost certainly the Google API key (not enabled, key-restricted, or billing). Nothing was overwritten` +
      `${keptExisting ? `; ${keptExisting} existing pins kept` : ''}.`
  }
  return keptExisting ? ` (${keptExisting} kept — lookup failed, existing pin preserved.)` : ''
}

function placesQueryFor(row: GeocodingRow): string {
  return buildPlacesQuery({ name: row.name, address_1: row.address_1, city: row.city, area: row.area })
}
function mapsSearchUrl(row: GeocodingRow): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(placesQueryFor(row))}`
}

const SCOPE_OPTIONS: Array<{ value: GeocodeScope; label: string }> = [
  { value: 'imprecise', label: 'All imprecise — also re-do city-level pins (recommended)' },
  { value: 'unmapped', label: 'Unmapped only — no coordinates (not on the map)' },
  { value: 'attention', label: 'Needs attention only — no coords or edited address' },
  { value: 'stale', label: 'Stale only — address changed since last geocode' },
  { value: 'all', label: 'Everything active (except manual pins)' },
]

export function GeocodingClient({ data, initialScope, siteId = null, siteResult = null }: {
  data: GeocodingPageData
  initialScope?: GeocodeScope
  /** `?site=` as the server read it, and what that read found. */
  siteId?: string | null
  siteResult?: GeocodingSiteResult | null
}) {
  const [pending, start] = useTransition()
  const [report, setReport] = useState<string | null>(null)
  const [scope, setScope] = useState<GeocodeScope>(initialScope ?? 'imprecise')
  const [lowConfidence, setLowConfidence] = useState<LowConfidenceSuggestion[]>([])

  // The site open in "Find any site" has its editor there; a second one below would hold its own state.
  const listed = data.needsAttention.filter((row) => !(siteResult?.kind === 'found' && row.id === siteResult.row.id))

  function dryRun() {
    start(async () => {
      const r = await runBatchGeocode(true, scope)
      if ('error' in r) { setReport(`Error: ${r.error}`); return }
      setLowConfidence(r.lowConfidence)
      setReport(`Dry run: ${r.report.precisePct}% precise of ${r.report.total} in scope — ` +
        `rooftop ${r.report.counts.rooftop}, range ${r.report.counts.range}, ` +
        `approximate ${r.report.counts.approximate}, failed ${r.report.counts.failed}` +
        `${sourceBreakdown(r.report.bySource) ? ` (${sourceBreakdown(r.report.bySource)})` : ''}.` +
        failureHint(r.report, r.keptExisting))
    })
  }
  function commit() {
    start(async () => {
      const r = await runBatchGeocode(false, scope)
      if ('error' in r) { setReport(`Error: ${r.error}`); return }
      setLowConfidence(r.lowConfidence)
      setReport(`Geocoded ${r.report.total} sites` +
        `${sourceBreakdown(r.report.bySource) ? ` — ${sourceBreakdown(r.report.bySource)}` : ''}` +
        `${r.writeErrors ? ` (${r.writeErrors} write errors — check server logs)` : ''}.` +
        failureHint(r.report, r.keptExisting) + ' Reload to see the updated list.')
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="text-sm text-gray-700">
          <strong>{data.mappedPrecise}</strong> of <strong>{data.activeTotal}</strong> active sites precisely mapped ·{' '}
          <strong>{data.needsAttention.length}</strong> need attention
          {sourceBreakdown(data.preciseBySource) && (
            <span className="text-gray-500"> · {sourceBreakdown(data.preciseBySource)}</span>
          )}
        </div>
        <label className="ml-auto flex min-w-0 max-w-full items-center gap-1.5 text-sm text-gray-600">
          <span className="sr-only sm:not-sr-only">Scope</span>
          <select value={scope} onChange={(e) => setScope(e.target.value as GeocodeScope)} disabled={pending}
            className={cn(TAP_SELECT_MD, 'min-w-0 rounded-lg border border-gray-300 px-2 py-1.5 text-base md:text-sm disabled:opacity-50')}>
            {SCOPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        <button onClick={dryRun} disabled={pending}
          className={cn(TAP_MD, 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm disabled:opacity-50')}>
          {pending ? 'Working…' : 'Dry run'}
        </button>
        <button onClick={commit} disabled={pending}
          className={cn(TAP_MD, 'rounded-lg bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-50')}>
          Geocode now
        </button>
      </div>

      <p className="text-xs text-gray-500">
        {data.withCoords} of {data.activeTotal} active sites have coordinates
        {data.lastGeocodedAt ? ` · last geocoded ${formatPhtDateTime(data.lastGeocodedAt, 'medium')}` : ' · never geocoded'}
      </p>

      {report && <p className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-800">{report}</p>}

      {lowConfidence.length > 0 && (
        <LowConfidencePanel
          items={lowConfidence}
          onResolved={(id) => setLowConfidence((prev) => prev.filter((s) => s.id !== id))}
        />
      )}

      <FindSite siteId={siteId} result={siteResult} />

      {(listed.length > 0 || data.needsAttention.length === 0) && (
        <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200">
          {listed.map((row) => <GeocodingRowItem key={row.id} row={row} />)}
          {data.needsAttention.length === 0 && (
            <li className="px-3 py-6 text-center text-sm text-gray-500">All active sites are precisely mapped 🎉</li>
          )}
        </ul>
      )}
    </div>
  )
}

// Any active site, including one whose pin is exact but wrong (never in the list below). The picked site lives
// in `?site=` because the server reads it, so picking navigates.
function FindSite({ siteId, result }: { siteId: string | null; result: GeocodingSiteResult | null }) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [navigating, startNavigation] = useTransition()
  const labelId = useId()
  // The picker holds its own selection, so it is remounted only when the URL names a site it is not already
  // holding (Back/Forward). Remounting on our own pick or clear would wipe what is being typed.
  const [picker, setPicker] = useState({ held: siteId, seen: siteId, key: 0 })
  if (picker.seen !== siteId) {
    setPicker({ held: siteId, seen: siteId, key: picker.held === siteId ? picker.key : picker.key + 1 })
  }
  const found = result?.kind === 'found' ? result : null

  function open(id: string | null) {
    setPicker((p) => ({ ...p, held: id }))
    const params = new URLSearchParams(searchParams.toString())
    if (id) params.set('site', id)
    else params.delete('site')
    const query = params.toString()
    startNavigation(() => router.push(query ? `${pathname}?${query}` : pathname, { scroll: false }))
  }

  return (
    <Panel title="Find any site">
      <div role="group" aria-labelledby={labelId}>
        <p id={labelId} className="text-sm font-medium text-foreground">Site</p>
        <p className="mb-2 text-xs text-muted-foreground">Search any active site to see its pin and move it.</p>
        <DetachmentPicker
          key={picker.key}
          name="site"
          defaultValue={found?.row.id}
          defaultLabel={found?.row.name}
          defaultSubLabel={found ? [found.row.city, found.row.area].filter(Boolean).join(' · ') : undefined}
          placeholder="Search site by name…"
          onChange={(d) => open(d?.id ?? null)}
        />
      </div>
      {navigating ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">Loading…</p>
      ) : found ? (
        <ul className="mt-3 rounded-lg border">
          <GeocodingRowItem key={found.row.id} row={found.row} found={{ precise: found.precise }} />
        </ul>
      ) : result ? (
        <p role="alert" className="mt-3 text-sm text-danger-fg">
          {result.kind === 'read-failed' ? loadFailedText('that site') : 'That site is not active or no longer exists.'}
        </p>
      ) : null}
    </Panel>
  )
}

// Places found a candidate the confidence guard wasn't sure about. Let the admin
// eyeball each and one-click accept it as a manual pin (or ignore + pin by hand).
function LowConfidencePanel({
  items, onResolved,
}: { items: LowConfidenceSuggestion[]; onResolved: (id: string) => void }) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
      <p className="text-sm font-medium text-amber-900">
        Places suggested {items.length} location{items.length !== 1 ? 's' : ''} we weren’t sure about — confirm each:
      </p>
      <ul className="mt-2 divide-y divide-amber-200">
        {items.map((s) => <LowConfidenceItem key={s.id} s={s} onResolved={onResolved} />)}
      </ul>
    </div>
  )
}

function LowConfidenceItem({
  s, onResolved,
}: { s: LowConfidenceSuggestion; onResolved: (id: string) => void }) {
  const [pending, start] = useTransition()
  const [msg, setMsg] = useState<string | null>(null)
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${s.lat},${s.lng}`

  function confirm() {
    start(async () => {
      const r = await confirmPlacesSuggestion(s.id, s.lat, s.lng)
      if ('error' in r) { setMsg(r.error); return }
      onResolved(s.id)
    })
  }

  return (
    <li className="py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-gray-900">{s.name}</span>
        <span className="text-gray-500">→ {s.placeName || 'candidate'}</span>
        <a href={mapsUrl} target="_blank" rel="noopener noreferrer"
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-blue-600 underline hover:text-blue-800')}>Preview ↗</a>
        <button onClick={confirm} disabled={pending}
          className={cn(TAP_MD, 'ml-auto rounded bg-amber-600 px-2 py-1 text-xs text-white disabled:opacity-50')}>
          {pending ? '…' : 'Use this'}
        </button>
      </div>
      <p className="mt-0.5 text-xs text-gray-500">{s.placeAddress}</p>
      {msg && <p className="mt-0.5 text-xs text-red-600">{msg}</p>}
    </li>
  )
}

// `found` = the site picked in "Find any site": it also shows its current pin and profile link.
function GeocodingRowItem({ row, found }: { row: GeocodingRow; found?: { precise: boolean } }) {
  const [pending, start] = useTransition()
  const [link, setLink] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()

  function save() {
    setMsg(null)
    start(async () => {
      try {
        const r = await setDetachmentLocationFromMapsLink(row.id, link)
        // An ok result revalidates the page (no client refresh); a returned error does not, so it runs a refresh
        // that an earlier rejected call left owed.
        const owed = noteServerReached()
        if ('error' in r) { setMsg(r.error); if (owed) void safeRefresh(); return }
        setMsg('Saved — pin locked to your link.')
      } catch (e) {
        // The pin may have been written with only the response lost: fixed text, one breadcrumb, one probed refresh.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'detachments:set-pin')
        setMsg(actionFailureText(e, maybeDoneText('Set pin', 'saved')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  function reGeocode() {
    start(async () => {
      const r = await runSingleGeocode(row.id)
      if ('error' in r) { setMsg(r.error); return }
      setMsg(`Re-geocoded: ${r.precision} (via ${r.source === 'places' ? 'Places' : 'address'})` +
        `${r.suggestion ? ` · Places also suggested "${r.suggestion.placeName}" — paste its link below if that's right` : ''}. Reload to refresh the list.`)
    })
  }

  const status = row.latitude == null ? 'no coordinates'
    : row.geocode_stale ? 'address changed (stale)'
    : `${row.geocode_precision ?? 'unknown'}`

  const currentPin = formatCoords(row.latitude, row.longitude)

  return (
    <li className="px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words font-medium text-gray-900">{row.name}</span>
        <span className="text-gray-500">· {row.city ?? '—'} · {status}</span>
        <a href={mapsSearchUrl(row)} target="_blank" rel="noopener noreferrer"
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-blue-600 underline hover:text-blue-800')}>
          Find on Google Maps ↗
        </a>
        {/* A lookup would replace an exact pin, so the found site offers it only when the pin is not exact. */}
        {!found?.precise && (
          <button onClick={reGeocode} disabled={pending}
            className={cn(TAP_MD, 'rounded border border-gray-300 px-2 py-0.5 text-xs text-gray-700 disabled:opacity-50')}>
            {pending ? '…' : 'Re-geocode'}
          </button>
        )}
      </div>
      {found && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-foreground">Current pin: {currentPin ?? 'none yet'}</span>
          {currentPin && (
            <a href={`https://www.google.com/maps/search/?api=1&query=${row.latitude},${row.longitude}`} target="_blank" rel="noopener noreferrer"
              className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
              Open current pin ↗
            </a>
          )}
          <Link href={`/dashboard/admin/clients/detachments/${row.id}`} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
            Site profile
          </Link>
        </div>
      )}
      <p className="mt-0.5 text-xs text-gray-400">Searches: {placesQueryFor(row)}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <input value={link} onChange={(e) => setLink(e.target.value)}
          placeholder="Paste Google Maps link or lat,lng"
          className={cn(TAP_MD, 'min-w-0 flex-1 rounded border border-gray-300 px-2 py-1 text-base md:text-xs')} />
        <button onClick={save} disabled={pending || !link.trim()}
          className={cn(TAP_MD, 'rounded bg-gray-900 px-2 py-1 text-xs text-white disabled:opacity-50')}>
          {pending ? '…' : 'Set pin'}
        </button>
      </div>
      {msg && <p className="mt-1 text-xs text-gray-600">{msg}</p>}
    </li>
  )
}
