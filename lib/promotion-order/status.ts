// Where one detachment stands with its promotion orders.
import { diffDaysPHT } from '@/lib/datetime/pht'
import { differenceFingerprint } from './changes'
import type { OrderChange, OrderNote, OrderRef, SiteOrderStatus, SiteStatus } from './types'

/** One order naming the site, in any state. */
export interface StatusOrder extends OrderRef {
  createdAt: string
  /** The day it was made (Manila). */
  madeOn: string
  /** false: a paper typed in without its people. */
  peopleListed: boolean
  signedCount: number
  signatureCount: number
}

const later = (a: string, b: string) => (a === b ? 0 : a > b ? 1 : -1)
/** The database's own order of "newest": order date, then creation time, then id. */
const newestFirst = (a: StatusOrder, b: StatusOrder) => later(b.orderDate, a.orderDate) || later(b.createdAt, a.createdAt) || later(b.id, a.id)

export function newestOrder<T extends StatusOrder>(orders: readonly T[]): T | null {
  return [...orders].filter((o) => o.state !== 'cancelled').sort(newestFirst)[0] ?? null
}

const refOf = ({ id, number, kind, orderDate, state }: StatusOrder): OrderRef => ({ id, number, kind, orderDate, state })

export interface SiteStatusInput {
  today: string
  /** Every order naming the site. */
  orders: readonly StatusOrder[]
  /** Today's people against newestOrder(orders); null when there is nothing to compare. */
  difference: { changes: OrderChange[]; notes: OrderNote[] } | null
  /** The site's "no new order needed" records. */
  waivers: readonly { orderId: string; fingerprint: string }[]
}

export function siteOrderStatus({ today, orders, difference, waivers }: SiteStatusInput): SiteOrderStatus {
  const newest = newestOrder(orders)
  const inForce = newestOrder(orders.filter((o) => o.state === 'signed' && o.orderDate <= today))
  const changes = newest ? difference?.changes ?? [] : []
  const fingerprint = changes.length > 0 ? differenceFingerprint(changes) : null
  const waived = fingerprint !== null && waivers.some((w) => w.orderId === newest?.id && w.fingerprint === fingerprint)
  let status: SiteStatus
  if (!newest) status = 'none'
  else if (changes.length > 0 && !waived) status = 'outdated'
  else status = newest.state === 'signed' ? 'signed' : 'waiting'
  return {
    status,
    newest: newest ? refOf(newest) : null,
    countsToday: inForce ? refOf(inForce) : null,
    changes,
    notes: newest ? difference?.notes ?? [] : [],
    fingerprint,
    waived,
    notChecked: !!newest && newest.kind === 'paper' && !newest.peopleListed,
    signedCount: newest?.signedCount ?? 0,
    signatureCount: newest?.signatureCount ?? 0,
    waitingDays: newest?.state === 'waiting' ? diffDaysPHT(newest.madeOn, today) : null,
  }
}
