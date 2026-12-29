// lib/store-shifts/evidence-strength.ts
//
// How far a backfill suggestion can be trusted (spec §5.4). Start tier from how many
// start sound-offs fit the suggested hour; then caps — a start that would mark many
// late, an end time we derived from thin evidence (or did not derive at all), or a
// pair the save would refuse never counts as strong.

import { dutyWindowError } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { ShiftEvidence } from './dq-evidence'
import type { EndBasis } from './dq-fix-suggest'

export type Tier = 'strong' | 'some' | 'mixed' | 'few' | 'none'
export const TIER_ORDER: Tier[] = ['none', 'few', 'mixed', 'some', 'strong']

export const STRONG_MIN_STARTS = 15
export const SOME_MIN_STARTS = 5
export const MIN_SHARE = 0.6
export const MIN_ENDS = 5
/** A suggested start that would mark more than this share of sign-ins late is not to be trusted. */
export const MAX_LATE_SHARE = 0.2

export interface ShiftConfidence {
  starts: number
  startShare: number | null
  ends: number
  endShare: number | null
  lastDate: string | null
  endBasis: EndBasis
  tier: Tier
  /** share of start sound-offs the suggested start would mark late; null with none */
  lateShare: number | null
  /** the hour weekends usually start, when it differs from the suggested (weekday) one */
  weekendStartHour: number | null
}

const rank = (t: Tier) => TIER_ORDER.indexOf(t)
const cap = (t: Tier, max: Tier): Tier => (rank(t) > rank(max) ? max : t)

function startTier(starts: number, share: number | null): Tier {
  if (starts === 0) return 'none'
  if (starts < SOME_MIN_STARTS) return 'few'
  if ((share ?? 0) < MIN_SHARE) return 'mixed'
  return starts >= STRONG_MIN_STARTS ? 'strong' : 'some'
}

/** True when the usual clock-out hour falls before the suggested end, on the 24 h circle. */
function clocksOutBefore(clockOutHour: number, end: string): boolean {
  const [h, m] = end.split(':').map(Number)
  return (((clockOutHour * 60 - (h * 60 + m)) % 1440) + 1440) % 1440 >= 720
}

export function shiftConfidence(ev: ShiftEvidence, s: { start: string; end: string; endBasis: EndBasis }): ShiftConfidence {
  const startShare = ev.soundoffs45d > 0 ? ev.modalStartCount / ev.soundoffs45d : null
  const endShare = ev.ends > 0 ? ev.modalEndCount / ev.ends : null
  let tier = startTier(ev.soundoffs45d, startShare)
  if (s.endBasis === 'clock_out' && !(ev.ends >= MIN_ENDS && (endShare ?? 0) >= MIN_SHARE)) tier = cap(tier, 'mixed')
  if (s.endBasis === 'min_rate' || s.endBasis === 'fallback') tier = cap(tier, 'mixed')
  if ((ev.lateShare ?? 0) > MAX_LATE_SHARE) tier = cap(tier, 'mixed')
  // The start was pushed an hour later, yet the clock-outs argue for the earlier one.
  if (ev.startMoved && ev.modalEndHour != null && clocksOutBefore(ev.modalEndHour, s.end)) tier = cap(tier, 'mixed')
  if (dutyWindowError(s.start, s.end)) tier = cap(tier, 'mixed')
  if (s.start === s.end) tier = cap(tier, 'few')
  return {
    starts: ev.soundoffs45d, startShare, ends: ev.ends, endShare, lastDate: ev.lastSoundoffDate, endBasis: s.endBasis, tier,
    lateShare: ev.lateShare, weekendStartHour: ev.weekendStartHour,
  }
}

export function weakestTier(tiers: Tier[]): Tier {
  return tiers.length === 0 ? 'none' : tiers.reduce((a, b) => (rank(b) < rank(a) ? b : a))
}

export const isPreticked = (t: Tier) => t === 'strong' || t === 'some'
