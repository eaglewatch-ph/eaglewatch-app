// Saving new orders. The request key names one Save of one page: whatever is pressed again with it, the orders are made
// once, and no answer says "not saved" without first looking whether an earlier try saved them. Orders found that way are
// the answer only when they have the date and detachments, as printed, being saved now. The caller gates first.
import 'server-only'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { buildDrafts, toCreatePayload } from '../create'
import { readinessText } from '../readiness'
import { loadBatch } from '../records'
import { BLOCKING_READINESS, type DraftSet, type SavedOrder } from '../types'
import {
  SAVE_BUSY_TEXT, SAVE_CHANGED_TEXT, SAVE_RETRY_TEXT, promotionFailure, savedBeforeText, type SaveOrdersResult, type SavedRef,
} from './results'
import { callPromotionFunction, revalidatePromotionOrders, savedRefs } from './rpc'

export interface SaveOrdersInput {
  requestKey: string
  orderDate: string
  orders: { siteIds: string[] }[]
  /** Of the sheet on screen. */
  fingerprint: string
}

/** The sheet as it would be saved now; null when a read does not answer. */
export async function loadDrafts(orders: { siteIds: string[] }[], orderDate: string): Promise<DraftSet | null> {
  try {
    const supabase = await createClient()
    return await buildDrafts(supabase, orders.map((o) => ({ siteIds: o.siteIds })), orderDate, getRequestTodayPHT())
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw error
    console.error('[promotion-order] sheet not loaded', { error })
    return null
  }
}

/** The orders this request key already saved. 'busy': a save of this key is still running. */
async function find(actorId: string, requestKey: string): Promise<SavedRef[] | 'none' | 'busy' | 'unknown'> {
  const res = await callPromotionFunction('find_promotion_orders', { p_actor: actorId, p_request_key: requestKey }, { id: requestKey })
  if (!res.answer) return 'unknown'
  const { result, orders } = res.answer
  if (result === 'found') return savedRefs(orders)
  return result === 'none' || result === 'busy' ? result : 'unknown'
}

function saved(requestKey: string, orders: SavedRef[]): SaveOrdersResult {
  revalidatePromotionOrders()
  return { ok: true, data: { requestKey, orders } }
}

/** The same order date, and the same detachments on each order in the order they print. Which order comes first does not matter. */
function sameSave(made: SavedOrder[], input: SaveOrdersInput): boolean {
  const groups = (lists: (string | null)[][]) => JSON.stringify([...lists].sort())
  return made.every((o) => o.orderDate === input.orderDate)
    && groups(made.map((o) => o.sites.map((s) => s.detachmentId))) === groups(input.orders.map((o) => [...new Set(o.siteIds)]))
}

/** The answer when this request key has saved `orders`: saved, unless what is being saved now is something else. */
async function already(input: SaveOrdersInput, orders: SavedRef[]): Promise<SaveOrdersResult> {
  const { requestKey } = input
  let made: SavedOrder[]
  try {
    made = await loadBatch(await createClient(), requestKey)
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw error
    console.error('[promotion-order] saved orders not read', { id: requestKey, error })
    return { error: SAVE_RETRY_TEXT }
  }
  if (sameSave(made, input)) return saved(requestKey, orders)
  revalidatePromotionOrders()
  return { error: savedBeforeText(orders), code: 'saved_before' }
}

/** Before a refusal goes out: an earlier try may have saved in the meantime. */
async function refuse(actorId: string, input: SaveOrdersInput, refusal: SaveOrdersResult): Promise<SaveOrdersResult> {
  const again = await find(actorId, input.requestKey)
  if (Array.isArray(again)) return already(input, again)
  if (again === 'busy') return { error: SAVE_BUSY_TEXT }
  return again === 'none' ? refusal : { error: SAVE_RETRY_TEXT }
}

/** One entry per order; `orders` are in the order of `drafts` (batch number). */
async function audit(requestKey: string, orders: SavedRef[], drafts: DraftSet): Promise<void> {
  for (const [i, order] of orders.entries()) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.promotionOrder.create, resourceType: 'promotion_order', resourceId: order.id,
      metadata: { order_number: order.number, request_key: requestKey, detachment_ids: drafts.orders[i]?.sites.map((s) => s.detachmentId) ?? [] },
    })
  }
}

export async function saveOrders(actorId: string, input: SaveOrdersInput): Promise<SaveOrdersResult> {
  const { requestKey, orderDate, orders, fingerprint } = input

  const first = await find(actorId, requestKey)
  if (Array.isArray(first)) return already(input, first)
  if (first !== 'none') return { error: first === 'busy' ? SAVE_BUSY_TEXT : SAVE_RETRY_TEXT }

  const drafts = await loadDrafts(orders, orderDate)
  if (!drafts) return { error: SAVE_RETRY_TEXT }
  const blocking = drafts.orders.flatMap((o) => o.readiness).find((item) => BLOCKING_READINESS.has(item.kind))
  if (blocking) return refuse(actorId, input, { error: readinessText(blocking) })
  if (drafts.fingerprint !== fingerprint) return refuse(actorId, input, { error: SAVE_CHANGED_TEXT, code: 'changed', data: drafts })

  const res = await callPromotionFunction('create_promotion_orders',
    { p_actor: actorId, p_request_key: requestKey, p_orders: toCreatePayload(drafts) }, { id: requestKey })
  if (!res.answer) {
    // The save may have gone through with its answer lost.
    const after = await find(actorId, requestKey)
    if (!Array.isArray(after)) return { error: after === 'busy' ? SAVE_BUSY_TEXT : SAVE_RETRY_TEXT }
    const answer = await already(input, after)
    // Another try's orders are that try's to record.
    if (!('code' in answer && answer.code === 'saved_before')) await audit(requestKey, after, drafts)
    return answer
  }

  const { result, repeat, detachment_id } = res.answer
  if (result === 'saved') {
    const made = savedRefs(res.answer.orders)
    if (repeat) return already(input, made)
    await audit(requestKey, made, drafts)
    return saved(requestKey, made)
  }
  if (result === 'busy') return { error: SAVE_BUSY_TEXT }
  if (result === 'changed') {
    const fresh = await loadDrafts(orders, orderDate)
    return refuse(actorId, input, fresh ? { error: SAVE_CHANGED_TEXT, code: 'changed', data: fresh } : { error: SAVE_CHANGED_TEXT })
  }
  const { error } = promotionFailure('create_promotion_orders', result)
  const site = drafts.orders.flatMap((o) => o.sites).find((s) => s.detachmentId === detachment_id)
  return refuse(actorId, input, { error: site ? `${site.name}: ${error}` : error })
}
