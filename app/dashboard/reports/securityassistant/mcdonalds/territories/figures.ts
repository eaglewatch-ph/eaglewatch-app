// How the Territories list words a number: a figure that is not there yet (or failed) is never shown as 0.
import { regionLabel } from '@/lib/sa-territories/export'
import type { NumberDelta } from '@/lib/sa-territories/proposals'
import type { TerritoryRollup } from '@/lib/sa-territories/types'

export type RollupState = 'loading' | 'failed' | 'ready'
export const rollupState = (r: TerritoryRollup | null): RollupState => (r === null ? 'loading' : r.ok ? 'ready' : 'failed')

export const LOADING_TEXT = 'Loading numbers'
export const UNAVAILABLE_TEXT = 'unavailable'
export const ROLLUP_FAILED_TEXT = 'Hours and guards could not load. Refresh the page to try again.'
export const NO_KM = '—'

export const pendingText = (state: RollupState): string => (state === 'loading' ? LOADING_TEXT : UNAVAILABLE_TEXT)
export const numberText = (v: number): string => v.toLocaleString('en-PH', { maximumFractionDigits: 2 })
export const figureText = (v: number | null, state: RollupState): string => (v === null ? pendingText(state) : numberText(v))
export const kmValue = (v: number | null): string => (v === null ? NO_KM : `${v.toFixed(1)} km`)

const signed = (n: number, digits = 0): string => (n > 0 ? `+${n.toFixed(digits)}` : n.toFixed(digits))
/** "now -> proposed (+n)" for a store count. */
export const countText = (c: { current: number; proposed: number; delta: number }): string =>
  c.delta === 0 ? String(c.proposed) : `${c.current} → ${c.proposed} (${signed(c.delta)})`
/** The proposed km, with the change when both sides are known and it moved. */
export function kmChangeText(d: NumberDelta): string {
  if (d.proposed === null) return NO_KM
  if (d.delta === null || Math.abs(d.delta) < 0.05) return kmValue(d.proposed)
  return `${kmValue(d.proposed)} (${signed(d.delta, 1)})`
}

export function regionBreakdown(byRegion: Record<string, number>): string {
  return Object.entries(byRegion)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${regionLabel(k)} ${n}`)
    .join(' · ')
}
