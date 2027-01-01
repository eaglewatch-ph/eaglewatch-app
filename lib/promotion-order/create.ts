// The orders as they would be saved now (server), and the request the database takes for them.
import type { AmountSource, DraftSet } from './types'

/** One order of `create_promotion_orders`' p_orders. The order of each array is the printed order. */
export interface CreateOrderPayload {
  order_date: string
  header: Record<string, unknown>
  layout_version: number
  changes: unknown[] | null
  allowance_before: string | null
  allowance_after: string | null
  sites: {
    detachment_id: string
    detachment_name: string
    location: string
    seen_order_id: string | null
    lines: {
      print_no: number
      employee_id: string | null
      name_printed: string
      position: string | null
      shift: string | null
      label_printed: string | null
      supervisor_since: string | null
      position_since: string | null
      client_amount: number | null
      agency_amount: number | null
      amount_printed: string | null
      amount_source: AmountSource
    }[]
  }[]
  signatures: { role_label: string; name_printed: string; title_printed: string | null }[]
}

/** One draft per entry of `orders`, built from today's people. Throws on any read that does not answer. */
export async function buildDrafts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  orders: { siteIds: string[] }[],
  orderDate: string,
  today: string,
): Promise<DraftSet> {
  throw new Error(`not built yet: ${[supabase, orders, orderDate, today].length}`)
}

export function toCreatePayload(draftSet: DraftSet): CreateOrderPayload[] {
  throw new Error(`not built yet: ${draftSet.orders.length}`)
}
