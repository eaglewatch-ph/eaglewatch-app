// The sections of "All orders", read by the server page and by the list. Client-safe.
import type { StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import type { OrderState } from '@/lib/promotion-order/types'

export interface AllOrdersRow {
  id: string
  number: string | null
  orderDate: string
  state: OrderState
  sites: string[]
  signed: number
  signatures: number
}

export const ORDER_SECTIONS: (StatusTaxonomyEntry & { id: OrderState })[] = [
  { id: 'waiting', label: 'Not signed yet', tone: 'pending', emptyTitle: 'No order is waiting to be signed', emptyBody: '' },
  { id: 'signed', label: 'Signed', tone: 'approved', emptyTitle: 'No signed order yet', emptyBody: '' },
  { id: 'cancelled', label: 'Cancelled', tone: 'cancelled', emptyTitle: 'No cancelled order', emptyBody: '' },
]
