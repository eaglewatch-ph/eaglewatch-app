// app/dashboard/admin/clients/detachments/map/WorkforceSitePanel.tsx
'use client'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WORKFORCE_BUCKETS, BUCKET_META } from '@/lib/map-lenses/buckets'
import {
  getWorkforceSitePanel, getWorkforceSiteMovements,
  type WorkforceSitePanelResult, type PanelGuard, type SiteMovement,
} from './workforce-actions'
import { useWorkforceView } from './workforce-context'
import { useIsMobile } from '@/lib/use-is-mobile'
import type { LensPin, WorkforceBucket } from '@/lib/map-lenses/types'
import { DRIFT_NOTE } from './drift-badge'
import { driftReconciledNote } from './drift-reconciled-note'

// Date-only render anchored at noon UTC so the calendar day never shifts by zone.
function fmtDate(d: string): string {
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })
}

// ── WorkforceRosterBody ───────────────────────────────────────────────────────
// The full site roster body. Used inside the Leaflet popup (mobile inline) and
// inside the WorkforceSiteDrawer (desktop Sheet). Reads view mode from context.
// An optional `openCommandCenter` renders the "Command center" footer button.
export function WorkforceRosterBody({ pin, openCommandCenter, className }: { pin: LensPin; openCommandCenter?: () => void; className?: string }) {
  const view = useWorkforceView()
  const isRange = view.mode === 'range'

  const [data, setData] = useState<WorkforceSitePanelResult | null>(null)
  const [err, setErr] = useState(false)
  const [moves, setMoves] = useState<SiteMovement[] | null>(null)
  const [movesErr, setMovesErr] = useState(false)

  useEffect(() => {
    let alive = true
    if (isRange) {
      setMoves(null); setMovesErr(false)
      getWorkforceSiteMovements(pin.id, view.start, view.end).then((r) => { if (!alive) return; if ('error' in r) setMovesErr(true); else setMoves(r) })
    } else {
      setData(null); setErr(false)
      getWorkforceSitePanel(pin.id).then((r) => { if (!alive) return; if ('error' in r) setErr(true); else setData(r) })
    }
    return () => { alive = false }
  }, [pin.id, isRange, view.start, view.end])

  const byBucket = new Map<WorkforceBucket, PanelGuard[]>()
  for (const g of data?.guards ?? []) {
    const a = byBucket.get(g.bucket) ?? []
    a.push(g)
    byBucket.set(g.bucket, a)
  }

  return (
    <div className={className ?? 'min-w-[240px] max-w-[320px] max-h-[60dvh] overflow-y-auto text-sm'}>
      <div className="font-semibold text-gray-900">{pin.name}</div>
      <div className="mt-1 mb-2 text-xs text-gray-500">{pin.popup.subtitle}</div>

      {isRange ? (
        <>
          <div className="text-xs font-medium text-gray-700 mb-1">Triggering movements</div>
          {movesErr && <div className="text-xs text-red-600">Couldn&apos;t load movements.</div>}
          {!moves && !movesErr && <div className="text-xs text-gray-400">Loading…</div>}
          {moves && moves.length === 0 && <div className="text-xs text-gray-400">No movements in this range.</div>}
          {moves && moves.length > 0 && (
            <ul className="space-y-0.5">
              {moves.map((m) => (
                <li key={m.id} className="flex items-center justify-between gap-2">
                  <a href={`/dashboard/admin/human-resources/employees/${m.guardId}`} className={cn(TAP_MD, 'inline-flex items-center truncate text-gray-700 hover:underline')}>
                    {m.guardName}{' '}
                    <span style={{ color: m.bucket ? BUCKET_META[m.bucket].color : '#94a3b8' }}>→ {m.bucket ? BUCKET_META[m.bucket].short : m.movementType}</span>
                  </a>
                  <span className="shrink-0 text-xs text-gray-400">{fmtDate(m.date)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <>
          {err && <div className="text-xs text-red-600">Couldn&apos;t load roster.</div>}
          {!data && !err && <div className="text-xs text-gray-400">Loading roster…</div>}
          {data && data.guards.length === 0 && <div className="text-xs text-gray-400">No guards on record for this site.</div>}
          {WORKFORCE_BUCKETS.map((b) => {
            const list = byBucket.get(b) ?? []
            if (list.length === 0) return null
            const sorted = list.slice().sort((a, b) => (b.daysInStatus ?? -1) - (a.daysInStatus ?? -1))
            return (
              <div key={b} className="mb-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-gray-700">
                  <span aria-hidden="true" style={{ color: BUCKET_META[b].color }}>●</span>
                  {BUCKET_META[b].label} <span className="text-gray-400">({list.length})</span>
                </div>
                <ul className="mt-0.5 space-y-0.5">
                  {sorted.map((g) => (
                    <li key={g.id} className="flex items-center justify-between gap-2">
                      <a
                        href={`/dashboard/admin/human-resources/employees/${g.id}`}
                        className={cn(TAP_MD, 'inline-flex items-center truncate text-gray-700 hover:underline')}
                        title={g.guardCode ? `${g.name} · ${g.guardCode}` : g.name}
                      >
                        {g.name}
                      </a>
                      <span className="shrink-0 text-xs text-gray-400">{g.daysInStatus == null ? '—' : `${g.daysInStatus}d`}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </>
      )}

      <div className="mt-2 flex items-center gap-3 border-t border-gray-100 pt-2">
        <a href="/dashboard/admin/human-resources/placement-finder" className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-700 hover:underline')}>Find replacement →</a>
        {openCommandCenter && (
          <button type="button" onClick={openCommandCenter} className={cn(TAP_MD, 'text-xs font-medium text-gray-600 hover:underline')}>Command center</button>
        )}
      </div>
    </div>
  )
}

// ── WorkforceSitePanelTrigger ─────────────────────────────────────────────────
// Per-site panel shown inside the lens popup (desktop) / MapBottomSheet (mobile).
// On mobile: inline full roster body (current behavior).
// On desktop: compact summary chips + "View roster →" button that opens the Sheet.
export function WorkforceSitePanelTrigger({ pin, openCommandCenter }: { pin: LensPin; openCommandCenter: () => void }) {
  const view = useWorkforceView()
  const isMobile = useIsMobile()

  const driftHref = pin.drift ? `/dashboard/admin/clients/detachments/${pin.id}` : undefined
  const fullDriftNote = pin.drift ? driftReconciledNote(DRIFT_NOTE, pin.driftReconciledAt) : undefined

  if (isMobile) {
    // Mobile: inline roster body + drift nudge prepended when drifting.
    // Mirrors the desktop drift section so both paths are uniform.
    return (
      <>
        {driftHref && fullDriftNote && (
          <div className="mb-2 text-xs">
            <span className="text-amber-700" aria-hidden="true">⚠</span>{' '}
            <span className="text-amber-800">{fullDriftNote}</span>
            {' '}
            <a href={driftHref} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-amber-700 hover:underline')}>Resolve drift →</a>
          </div>
        )}
        <WorkforceRosterBody pin={pin} openCommandCenter={openCommandCenter} />
      </>
    )
  }

  // Desktop: compact summary + "View roster →" button.
  return (
    <div className="min-w-[200px] max-w-[280px] text-sm">
      <div className="font-semibold text-gray-900">{pin.name}</div>
      <div className="mt-0.5 mb-2 text-xs text-gray-500">{pin.popup.subtitle}</div>
      {pin.popup.rows.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 mb-2">
          {pin.popup.rows.map(([label, value]) => (
            <span key={label} className="text-xs text-gray-600">
              <span className="text-gray-400">{label}:</span> <strong>{value}</strong>
            </span>
          ))}
        </div>
      )}
      {driftHref && fullDriftNote && (
        <div className="mb-2 text-xs">
          <span className="text-amber-700" aria-hidden="true">⚠</span>{' '}
          <span className="text-amber-800">{fullDriftNote}</span>
        </div>
      )}
      <div className="flex items-center gap-3 border-t border-gray-100 pt-2">
        {view.openDrawer && (
          <button
            type="button"
            onClick={() => view.openDrawer!(pin)}
            className={cn(TAP_MD, 'text-xs font-medium text-blue-700 hover:underline')}
          >
            View roster →
          </button>
        )}
        {driftHref && (
          <a href={driftHref} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-amber-700 hover:underline')}>Resolve drift →</a>
        )}
        <button type="button" onClick={openCommandCenter} className={cn(TAP_MD, 'text-xs font-medium text-gray-600 hover:underline')}>Command center</button>
      </div>
    </div>
  )
}
