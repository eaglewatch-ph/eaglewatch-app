// The status words of Promotion Orders, one place for every screen.
import { StatusChip, type StatusChipProps } from '@/components/ui/status-chip'
import type { OrderState, SiteStatus } from '@/lib/promotion-order/types'

type Look = { text: string } & Pick<StatusChipProps, 'tone' | 'icon'>

/** Of a detachment. */
export const SITE_STATUS: Record<SiteStatus, Look> = {
  none: { text: 'No order', tone: 'danger' },
  outdated: { text: 'Needs a new order', tone: 'warning', icon: 'attention' },
  waiting: { text: 'Not signed yet', tone: 'warning', icon: 'waiting' },
  signed: { text: 'Signed', tone: 'success' },
}

/** Of one saved order. */
export const ORDER_STATE: Record<OrderState, Look> = {
  waiting: { text: 'Not signed yet', tone: 'warning', icon: 'waiting' },
  signed: { text: 'Signed', tone: 'success' },
  cancelled: { text: 'Cancelled', tone: 'neutral' },
}

const Chip = ({ text, ...look }: Look) => <StatusChip {...look}>{text}</StatusChip>

export const SiteStatusChip = ({ status }: { status: SiteStatus }) => <Chip {...SITE_STATUS[status]} />
export const OrderStateChip = ({ state }: { state: OrderState }) => <Chip {...ORDER_STATE[state]} />

/** "PO-2026-0014", or "Paper order" for one without a number. */
export const orderName = (order: { number: string | null }) => order.number ?? 'Paper order'

/** How many officers signed. An order also needs its signed copy, so a waiting one with every officer ticked still lacks that. */
export const signedText = (signed: number, total: number, state: OrderState) =>
  `${signed} of ${total} signed${state === 'waiting' && signed === total ? ', signed copy still to upload' : ''}`

/** How long an order has waited for its signatures. */
export const waitingText = (days: number) => (days <= 0 ? 'waiting since today' : `waiting ${days} day${days === 1 ? '' : 's'}`)
