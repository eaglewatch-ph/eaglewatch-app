// Who is printed on a promotion order. The one rule: counts, comparison, sheet and PDF all go through it.
import type { Position } from '@/lib/allowance/types'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

/** The positions an order lists, as stored. Security Assistants, a blank and any other wording are not listed. */
export const ORDER_POSITIONS: readonly Position[] = [
  'Detachment Commander',
  'Assistant Detachment Commander',
  'Supervisor',
  'Supervisor Reliever',
  'Safety Marshal',
  'CCTV',
]

export const isOrderPosition = (position: string | null | undefined): position is Position =>
  (ORDER_POSITIONS as readonly string[]).includes(position ?? '')

/** One assignment on an active detachment belongs on its order. */
export function isOrderEligible(p: { position: string | null | undefined; status: string | null | undefined }): boolean {
  return isOrderPosition(p.position) && !isPermanentOutStatus(p.status)
}
