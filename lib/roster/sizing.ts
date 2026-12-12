import type { NeedResult } from '@/lib/placement/need'
import type { RosterSlots } from './types'

export function rosterSlots(need: NeedResult): RosterSlots {
  const regulars = need.regularGap
  const relievers = need.relieverGap
  const total = need.need
  const buffer = Math.max(5, Math.ceil(total * 0.5))
  return { total, regulars, relievers, buffer }
}
