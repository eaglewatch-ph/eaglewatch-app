'use client'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { PopupFacts } from './pin-record'
import type { ProximityInfo } from './DetachmentMap'
import { ProximityPanel } from './ProximityPanel'

export function MapPinPopupBody({
  facts,
  profileHref,
  staffHref,
  driftHref,
  driftNote,
  onOpenCommandCenter,
  nearby,
}: {
  facts: PopupFacts
  profileHref: string
  staffHref?: string | null
  /** When present, renders a drift note + "Resolve drift →" anchor below staffHref. */
  driftHref?: string
  /** Short note shown alongside the drift link (e.g. "Duty window ≠ authorized IDOF hours"). */
  driftNote?: string
  onOpenCommandCenter: () => void
  nearby?: ProximityInfo
}) {
  return (
    <div style={{ minWidth: 210 }} data-testid="map-popup">
      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 4 }}>{facts.title}</div>
      <div style={{ fontSize: 12, color: '#475569' }}>{facts.subtitle}</div>
      {facts.rows.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: '#334155' }}>
          {facts.rows.map(([k, v]) => (
            <div key={k}><span style={{ color: '#94a3b8' }}>{k}:</span> {v}</div>
          ))}
        </div>
      )}
      {facts.approximate && (
        <div style={{ marginTop: 8, fontSize: 11, color: '#b45309', background: '#fef3c7', borderRadius: 6, padding: '2px 7px', display: 'inline-block' }}>
          <span aria-hidden="true">📍</span> approximate location
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, marginTop: 11 }}>
        <button
          type="button"
          onClick={onOpenCommandCenter}
          data-testid="open-command-center"
          className={TAP_MD}
          style={{ flex: 1, background: '#2563eb', color: '#fff', borderRadius: 8, padding: '7px 8px', fontSize: 12, fontWeight: 600, border: 0, cursor: 'pointer' }}
        >
          Open command center
        </button>
        <a
          href={profileHref}
          className={cn(TAP_MD, 'inline-flex items-center justify-center')}
          style={{ flex: 1, textAlign: 'center', background: '#f1f5f9', color: '#334155', borderRadius: 8, padding: '7px 8px', fontSize: 12, fontWeight: 600, border: '1px solid #e2e8f0', textDecoration: 'none' }}
        >
          Profile
        </a>
      </div>
      {staffHref && (
        <a
          href={staffHref}
          className={cn(TAP_MD, 'inline-flex items-center justify-center')}
          style={{ display: 'block', textAlign: 'center', marginTop: 7, background: '#fee2e2', color: '#b91c1c', borderRadius: 8, padding: '7px 8px', fontSize: 12, fontWeight: 600, border: '1px solid #fecaca', textDecoration: 'none' }}
        >
          Staff this site →
        </a>
      )}
      {driftHref && (
        <div style={{ marginTop: 7 }}>
          {driftNote && (
            <div style={{ fontSize: 11, color: '#92400e', marginBottom: 4 }}>
              <span aria-hidden="true">⚠</span> {driftNote}
            </div>
          )}
          <a
            href={driftHref}
            className={cn(TAP_MD, 'inline-flex items-center justify-center')}
            style={{ display: 'block', textAlign: 'center', background: '#fffbeb', color: '#92400e', borderRadius: 8, padding: '7px 8px', fontSize: 12, fontWeight: 600, border: '1px solid #fde68a', textDecoration: 'none' }}
          >
            Resolve drift →
          </a>
        </div>
      )}
      {nearby && <ProximityPanel info={nearby} />}
    </div>
  )
}
