// What every promotion order write shares: the call to its database function (service role, the account named in the
// arguments), and the new render of the pages that show orders. No authorization here: each caller gates first.
import 'server-only'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SavedRef } from './results'

const LIST_PATH = '/dashboard/admin/materials/promotion-order'

export interface FunctionAnswer {
  result?: string
  orders?: { id: string; order_number: string | null }[]
  repeat?: boolean
  state?: string
  version?: number
  file_id?: string
  detachment_id?: string
}

/** `answer` null: the database raised or did not answer; `code` says which error, '' when there is none. */
export async function callPromotionFunction(
  fn: string,
  args: Record<string, unknown>,
  ids: { id?: string; detachmentId?: string } = {},
): Promise<{ answer: FunctionAnswer } | { answer: null; code: string }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const { data, error } = await (createAdminClient() as any).rpc(fn, args)
  if (!error) return { answer: (data ?? {}) as FunctionAnswer }
  const code = String(error.code ?? '')
  console.error('[promotion-order] function call did not answer', { action: fn, code, ...ids, error })
  if (code === '42501') throw new Error('You do not have the right to change this.')
  return { answer: null, code }
}

export const savedRefs = (orders: FunctionAnswer['orders']): SavedRef[] =>
  (orders ?? []).map((o) => ({ id: o.id, number: o.order_number }))

/** The list, every order and site page, and every detachment tab: one file can change several of each. */
export function revalidatePromotionOrders(): void {
  revalidatePath(LIST_PATH)
  revalidatePath(`${LIST_PATH}/[orderId]`, 'page')
  revalidatePath(`${LIST_PATH}/site/[detachmentId]`, 'page')
  revalidatePath('/dashboard/admin/clients/detachments/[id]', 'page')
}
