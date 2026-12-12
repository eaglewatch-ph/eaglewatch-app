'use client'

import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

// Presentational summary strip for the detachment map.
// Operational and single-post counts are clickable — they push ?status= to the URL
// via the onPickStatus callback, which triggers a refetch in DetachmentMapView.

export type MapSummaryStripProps = {
  active: number
  operational: number
  singlePost: number
  /** Detachments with no coordinates (invisible on the map). */
  unmapped: number
  /** Detachments pinned at a city-centroid (hollow / imprecise). */
  approximate: number
  /** Coverage-health red count (critically short = no/under-half manning). */
  criticallyShort: number
  /** Coverage-health amber count (short but ≥ 50% manned). */
  short: number
  onPickStatus: (s: 'operational' | 'single_post') => void
  /** Filter the map to the "Understaffed today" preset (amber ∪ red). */
  onPickUnderstaffed: () => void
  /** Filter the map to red-only (critically short). */
  onPickCriticallyShort: () => void
  /** Export the critically-short (red) sites within the current filter as CSV (f3). */
  onExportCriticallyShort?: () => void
  /** Count of geocoded-but-stale (address-changed) rows. */
  geocodeStale: number
  /** Count of sites whose duty window ≠ authorized IDOF hours. */
  driftCount?: number
  /** Filter the map to drifting sites only. */
  onPickDrifting?: () => void
  /** Count of sites missing one or more tracked data fields. */
  dataGapCount?: number
  /** Filter the map to data-gap sites only. */
  onPickDataGap?: () => void
  className?: string
}

export function MapSummaryStrip({
  active,
  operational,
  singlePost,
  unmapped,
  approximate,
  criticallyShort,
  short,
  onPickStatus,
  onPickUnderstaffed,
  onPickCriticallyShort,
  onExportCriticallyShort,
  geocodeStale,
  driftCount,
  onPickDrifting,
  dataGapCount,
  onPickDataGap,
  className,
}: MapSummaryStripProps) {
  return (
    <div
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-600 ${className ?? ''}`}
    >
      <span>
        <strong className="text-gray-900">{active}</strong> active
      </span>

      <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>

      {/* Operational — clickable, emerald */}
      <button
        type="button"
        onClick={() => onPickStatus('operational')}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-sm')}
        title="Filter to operational only"
        aria-label={`Filter map to ${operational} operational detachments`}
      >
        <span style={{ color: '#10b981' }} aria-hidden="true">●</span>
        <span>
          <strong className="text-gray-900">{operational}</strong>{' '}
          <span className="text-gray-500">operational</span>
        </span>
      </button>

      <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>

      {/* Single-post — clickable, indigo */}
      <button
        type="button"
        onClick={() => onPickStatus('single_post')}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-sm')}
        title="Filter to single-post only"
        aria-label={`Filter map to ${singlePost} single-post detachments`}
      >
        <span style={{ color: '#6366f1' }} aria-hidden="true">◆</span>
        <span>
          <strong className="text-gray-900">{singlePost}</strong>{' '}
          <span className="text-gray-500">single-post</span>
        </span>
      </button>

      {/* Coverage-health chips — both filter the map to the "Understaffed today"
          preset (amber ∪ red). Red leads (urgency); amber follows when present. */}
      {criticallyShort > 0 && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <button
            type="button"
            onClick={onPickCriticallyShort}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 text-rose-700 hover:bg-rose-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500')}
            title="Filter the map to critically-short sites"
            aria-label={`Filter map to ${criticallyShort} critically short sites`}
          >
            <span style={{ color: '#dc2626' }} aria-hidden="true">●</span>
            <span>
              <strong>{criticallyShort}</strong> critically short
            </span>
          </button>
          {onExportCriticallyShort && (
            <button
              type="button"
              onClick={onExportCriticallyShort}
              title="Export critically-short sites (CSV)"
              aria-label="Export critically-short sites as CSV"
              className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded-md bg-rose-50 px-1.5 py-0.5 text-rose-700 hover:bg-rose-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500')}
            >
              <span aria-hidden="true">⤓</span>
            </button>
          )}
        </>
      )}

      {short > 0 && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <button
            type="button"
            onClick={onPickUnderstaffed}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-amber-800 hover:bg-amber-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500')}
            title="Filter the map to understaffed sites"
            aria-label={`Filter map to understaffed sites — ${short} short`}
          >
            <span style={{ color: '#f59e0b' }} aria-hidden="true">●</span>
            <span>
              <strong>{short}</strong> short
            </span>
          </button>
        </>
      )}

      {driftCount != null && driftCount > 0 && onPickDrifting && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <button
            type="button"
            onClick={onPickDrifting}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-amber-800 hover:bg-amber-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500')}
            title="Filter the map to drifting sites (duty window ≠ authorized IDOF hours)"
            aria-label={`Filter map to ${driftCount} drifting sites`}
          >
            <span style={{ color: '#d97706' }} aria-hidden="true">⚠</span>
            <span>
              <strong>{driftCount}</strong> drifting
            </span>
          </button>
        </>
      )}

      {dataGapCount != null && dataGapCount > 0 && onPickDataGap && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <button
            type="button"
            onClick={onPickDataGap}
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-amber-800 hover:bg-amber-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500')}
            title="Filter the map to sites with missing data fields"
            aria-label={`Filter map to ${dataGapCount} sites with data gaps`}
          >
            <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ border: '2px solid #d97706', background: 'transparent', boxSizing: 'border-box' }} aria-hidden="true" />
            <span>
              <strong>{dataGapCount}</strong> data gaps
            </span>
          </button>
        </>
      )}

      {unmapped > 0 && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <a
            href="/dashboard/admin/clients/detachments/geocoding?scope=unmapped"
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-amber-100 px-2 py-0.5 text-amber-900 hover:bg-amber-200 transition-colors')}
            title="No coordinates — these sites aren't on the map"
          >
            <span aria-hidden="true">⚠</span>
            <span>
              <strong>{unmapped}</strong> unmapped →
            </span>
          </a>
        </>
      )}

      {approximate > 0 && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <a
            href="/dashboard/admin/clients/detachments/geocoding?scope=imprecise"
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-amber-800 hover:bg-amber-100 transition-colors')}
            title="City-centroid pin — imprecise location"
          >
            <span aria-hidden="true">◎</span>
            <span>
              <strong>{approximate}</strong> approximate →
            </span>
          </a>
        </>
      )}

      {geocodeStale > 0 && (
        <>
          <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
          <a
            href="/dashboard/admin/clients/detachments/geocoding?scope=stale"
            className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md bg-orange-50 px-2 py-0.5 text-orange-800 hover:bg-orange-100 transition-colors')}
            title="Address changed since last geocode — re-geocode these"
          >
            <span aria-hidden="true">↻</span>
            <span>
              <strong>{geocodeStale}</strong> stale →
            </span>
          </a>
        </>
      )}
    </div>
  )
}

export default MapSummaryStrip
