'use client'

import type { DetachmentPanelData } from './panel-data'
import { formatHeadcountFill, formatAugmentationNote } from './command-drawer-helpers'
import { coverageHealth, type CoverageHealth } from '@/lib/detachments/coverage'
import { HEALTH_TINT, coverageHealthPinColor } from './map/pin-record'

// Only show expiry date when within 30 days of today (PHT).
export function isExpirySoon(validUntil: string | null): boolean {
  if (!validUntil) return false
  const today = new Date(Date.now() + 8 * 3600 * 1000)
  const expiry = new Date(validUntil + 'T12:00:00Z')
  const diff = (expiry.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)
  return diff <= 30
}

export function GuardsTodayCard({
  rosterCounts,
  thisDetachmentOnly = false,
}: {
  rosterCounts: { on_duty: number; incoming?: number; leave: number; awol: number }
  /** A main with subs: these are the main's OWN people while the headcount card beside it is the pool's. */
  thisDetachmentOnly?: boolean
}) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-3">
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Guards today</p>
      {thisDetachmentOnly && <p className="-mt-1 mb-2 text-[11px] font-medium text-gray-500">This detachment only</p>}
      <div className="flex gap-4">
        <div className="text-center">
          <p className="text-2xl font-bold text-gray-900">{rosterCounts.on_duty}</p>
          <p className="text-[11px] text-gray-500">On duty</p>
        </div>
        {/* D4: guards with an issued assignment order are on their way, never on duty. */}
        {(rosterCounts.incoming ?? 0) > 0 && (
          <div className="text-center">
            <p className="text-2xl font-bold text-sky-600">{rosterCounts.incoming}</p>
            <p className="text-[11px] text-gray-500">Incoming</p>
          </div>
        )}
        <div className="text-center">
          <p className="text-2xl font-bold text-amber-600">{rosterCounts.leave}</p>
          <p className="text-[11px] text-gray-500">On leave</p>
        </div>
        <div className="text-center">
          <p className="text-2xl font-bold text-red-600">{rosterCounts.awol}</p>
          <p className="text-[11px] text-gray-500">AWOL</p>
        </div>
      </div>
    </div>
  )
}

export function AuthorizedHeadcountCard({
  idof,
  onDutyCount,
  health,
  pooledWith,
  incoming,
  poolLabel,
}: {
  idof: DetachmentPanelData['idof']
  onDutyCount: number
  health?: CoverageHealth
  /** Name of the main when this detachment is a sub: the card shows its own posts but no staffing verdict. */
  pooledWith?: string | null
  /** Guards with an issued assignment order, on their way (D4) — never counted as on duty. */
  incoming?: number
  /** A main with subs: the figures below are the POOL's, and this line says so ("Pool: main + N sub"). */
  poolLabel?: string | null
}) {
  const grandForHealth = idof ? idof.ds + idof.dsAug + idof.ns + idof.nsAug : 0
  // Prefer the literal pin health (passed from the map) so the card matches the
  // pin exactly; recompute from IDOF vs on-duty when opened without a pin.
  // A pooled sub has no verdict of its own (spec §4/§8), whatever health the caller passed.
  // (A caller that only knows the pin health 'pooled', not the main's name, still gets the pooled card.)
  const isPooled = !!pooledWith || health === 'pooled'
  const mainName = pooledWith || 'its main detachment'
  const effHealth: CoverageHealth = isPooled ? 'pooled' : health ?? (idof ? coverageHealth(grandForHealth, onDutyCount).health : 'grey')

  return (
    <div className="rounded-lg border p-3" style={{ backgroundColor: HEALTH_TINT[effHealth], borderColor: coverageHealthPinColor(effHealth) }}>
      <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Authorized headcount</p>
      {poolLabel && <p className="-mt-1 mb-2 text-[11px] font-medium text-indigo-600">{poolLabel}</p>}
      {idof ? (() => {
        // Totals fold permanent (regular) + the signed temporary change
        // (augmentation adds, a temporary reduction subtracts), so the
        // authorized requirement — and the on-duty comparison — reflect both.
        // The temporary portion is broken out below; detachments without one
        // show no note.
        const dsTotal = idof.ds + idof.dsAug
        const nsTotal = idof.ns + idof.nsAug
        const grand = dsTotal + nsTotal
        const augNote = formatAugmentationNote(idof.dsAug, idof.nsAug)
        const fill = formatHeadcountFill(onDutyCount, grand)
        const incomingText = incoming && incoming > 0 ? ` · incoming ${incoming}` : ''
        return (
          <>
            <div className="flex gap-4">
              <div className="text-center">
                <p className="text-2xl font-bold text-gray-900">{dsTotal}</p>
                <p className="text-[11px] text-gray-500">DS</p>
              </div>
              <div className="text-center">
                <p className="text-2xl font-bold text-gray-900">{nsTotal}</p>
                <p className="text-[11px] text-gray-500">NS</p>
              </div>
              <div className="text-center">
                <p className="text-2xl font-bold text-gray-900">{grand}</p>
                <p className="text-[11px] text-gray-500">Total</p>
              </div>
            </div>
            {augNote && (
              <p className="mt-1 text-[11px] text-indigo-600">{augNote}</p>
            )}
            {idof.savedCount && (
              <p className="mt-1 text-[11px] text-gray-500">Saved count, no guard order</p>
            )}
            {isPooled ? (
              <p className="mt-1 text-xs font-medium text-indigo-600">
                Pooled with {mainName} — the staffing verdict is on the main detachment.
              </p>
            ) : (
              <p className={`mt-1 text-xs font-medium ${fill.tone === 'ok' ? 'text-green-600' : 'text-red-600'}`}>
                {fill.text}{incomingText}
              </p>
            )}
            {isExpirySoon(idof.validUntil) && (
              <p className="text-[11px] text-amber-600 mt-0.5">
                Expires {new Date(idof.validUntil! + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })}
              </p>
            )}
          </>
        )
      })() : (
        <p className="text-sm text-gray-400">No IDOF on file</p>
      )}
    </div>
  )
}
