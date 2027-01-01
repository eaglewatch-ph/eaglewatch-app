'use server'

// The actions of Materials > Promotion Order. Each needs an admin with edit of Materials and view of Clients or HR, goes
// through one database function that takes the account it acts for, and answers with a fixed text.

import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requirePromotionOrderEdit } from '@/lib/promotion-order/access'
import { isValidPromotionOrderDate } from '@/lib/promotion-order/format-pure'
import { loadSiteStatus } from '@/lib/promotion-order/list'
import {
  BAD_REQUEST_TEXT, NOTHING_TO_WAIVE_TEXT, PROMOTION_RETRY_TEXT, SCAN_TEXT, SHEET_LOAD_TEXT, promotionFailure,
  type ActionResult, type SaveOrdersResult, type ScanResult, type StartScanResult,
} from '@/lib/promotion-order/server/results'
import { callPromotionFunction, revalidatePromotionOrders } from '@/lib/promotion-order/server/rpc'
import { loadDrafts, saveOrders, type SaveOrdersInput } from '@/lib/promotion-order/server/save'
import { finishScan, linkScan, startScan } from '@/lib/promotion-order/server/scan'
import type { DraftSet, OrderState } from '@/lib/promotion-order/types'
import { SCAN_MAX_BYTES, isScanMime } from '@/lib/promotion-order/upload-rules'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'

async function gateEdit(): Promise<{ actorId: string } | { error: string }> {
  await requireAdmin()
  const access = await requirePromotionOrderEdit()
  if (!access.ok) return { error: access.error }
  const { actorId } = access
  const limit = await gate('default_server_action', `user:${actorId}`, { userId: actorId, resourceType: 'promotion_order' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  return { actorId }
}

const isDate = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
const isIdList = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length > 0 && ids.every(isUuid) && new Set(ids).size === ids.length

/** 1 to 25 orders, each with its sites, no site twice. */
function areOrders(orders: unknown): orders is { siteIds: string[] }[] {
  if (!Array.isArray(orders) || orders.length < 1 || orders.length > 25) return false
  return isIdList(orders.flatMap((o) => (Array.isArray(o?.siteIds) && o.siteIds.length > 0 ? o.siteIds : [null])))
}

// ─── Making orders ───────────────────────────────────────────────────────────

/** The sheet as it would be saved now. Writes nothing. */
export async function previewPromotionOrders(input: {
  orders: { siteIds: string[] }[]
  orderDate: string
}): Promise<{ ok: true; data: DraftSet } | { error: string }> {
  const who = await gateEdit()
  if ('error' in who) return who
  if (!areOrders(input.orders) || !isDate(input.orderDate)) return { error: BAD_REQUEST_TEXT }
  const drafts = await loadDrafts(input.orders, input.orderDate)
  return drafts ? { ok: true, data: drafts } : { error: SHEET_LOAD_TEXT }
}

export async function savePromotionOrders(input: SaveOrdersInput): Promise<SaveOrdersResult> {
  const who = await gateEdit()
  if ('error' in who) return who
  if (!isUuid(input.requestKey) || !areOrders(input.orders) || !isDate(input.orderDate) || !input.fingerprint) return { error: BAD_REQUEST_TEXT }
  // A half-typed year such as 0202 is a well-formed date, and a saved order keeps it.
  if (!isValidPromotionOrderDate(input.orderDate)) return { error: 'Check the order date, then save again.' }
  return saveOrders(who.actorId, input)
}

// ─── One order ───────────────────────────────────────────────────────────────

export async function cancelPromotionOrder(input: {
  orderId: string
  reason: string
  version: number
}): Promise<ActionResult<{ orderId: string }>> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { orderId, reason, version } = input
  if (!isUuid(orderId) || typeof reason !== 'string' || !Number.isInteger(version)) return { error: BAD_REQUEST_TEXT }
  const res = await callPromotionFunction('cancel_promotion_order',
    { p_actor: who.actorId, p_order: orderId, p_reason: reason, p_expected_version: version }, { id: orderId })
  if (!res.answer) return { error: PROMOTION_RETRY_TEXT, reread: true }
  if (res.answer.result !== 'cancelled') return promotionFailure('cancel_promotion_order', res.answer.result)
  await logAuditEvent({ action: AUDIT_ACTIONS.promotionOrder.cancel, resourceType: 'promotion_order', resourceId: orderId })
  revalidatePromotionOrders()
  return { ok: true, data: { orderId } }
}

/** `signedOn` null unticks. Lines that are not sent stay as they are. */
export async function savePromotionSignatures(input: {
  orderId: string
  slots: { slotNo: number; signedOn: string | null }[]
  version: number
}): Promise<ActionResult<{ state: OrderState; version: number }>> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { orderId, slots, version } = input
  if (!isUuid(orderId) || !Array.isArray(slots) || slots.length === 0 || !Number.isInteger(version)) return { error: BAD_REQUEST_TEXT }
  const res = await callPromotionFunction('save_promotion_signatures', {
    p_actor: who.actorId, p_order: orderId, p_expected_version: version,
    p_slots: slots.map((s) => ({ slot_no: s.slotNo, signed_on: s.signedOn })),
  }, { id: orderId })
  if (!res.answer) return { error: PROMOTION_RETRY_TEXT, reread: true }
  if (res.answer.result !== 'saved') return promotionFailure('save_promotion_signatures', res.answer.result)
  const now = { state: res.answer.state as OrderState, version: res.answer.version as number }
  // the same version: every line already said this
  if (now.version !== version) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.promotionOrder.signatures, resourceType: 'promotion_order', resourceId: orderId,
      metadata: { slot_nos: slots.map((s) => s.slotNo), state: now.state },
    })
    revalidatePromotionOrders()
  }
  return { ok: true, data: now }
}

/** "No new order needed": for today's difference with the site's newest order, which is worked out here. */
export async function waivePromotionChange(input: {
  detachmentId: string
  /** The newest order as the page showed it. */
  orderId: string
  /** Of the difference the page showed. */
  fingerprint: string
  reason: string
}): Promise<ActionResult<{ repeat: boolean }>> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { detachmentId, orderId, fingerprint, reason } = input
  if (!isUuid(detachmentId) || !isUuid(orderId) || typeof fingerprint !== 'string' || !fingerprint || typeof reason !== 'string') {
    return { error: BAD_REQUEST_TEXT }
  }
  if (!reason.trim()) return promotionFailure('waive_promotion_change', 'reason_needed')
  let status: Awaited<ReturnType<typeof loadSiteStatus>>
  try {
    status = await loadSiteStatus(await createClient(), detachmentId, getRequestTodayPHT())
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw error
    console.error('[promotion-order] site status not loaded', { detachmentId, error })
    return { error: PROMOTION_RETRY_TEXT }
  }
  if (status.newest?.id !== orderId) return promotionFailure('waive_promotion_change', 'changed')
  if (!status.fingerprint) return { error: NOTHING_TO_WAIVE_TEXT, reread: true }
  // Only what was on screen is waved off.
  if (status.fingerprint !== fingerprint) return promotionFailure('waive_promotion_change', 'changed')
  if (status.waived) {
    // Someone else recorded it: the list this page shows is behind.
    revalidatePromotionOrders()
    return { ok: true, data: { repeat: true } }
  }
  const res = await callPromotionFunction('waive_promotion_change',
    { p_actor: who.actorId, p_detachment: detachmentId, p_order: orderId, p_fingerprint: status.fingerprint, p_reason: reason },
    { id: orderId, detachmentId })
  if (!res.answer) return { error: PROMOTION_RETRY_TEXT, reread: true }
  if (res.answer.result !== 'saved') return promotionFailure('waive_promotion_change', res.answer.result)
  await logAuditEvent({
    action: AUDIT_ACTIONS.promotionOrder.change_waived, resourceType: 'promotion_order', resourceId: orderId,
    metadata: { detachment_id: detachmentId },
  })
  revalidatePromotionOrders()
  return { ok: true, data: { repeat: false } }
}

// ─── Signed copies ───────────────────────────────────────────────────────────

/** Step 1 of an upload (lib/promotion-order/upload-signed-copy.ts): where the browser may put the file. */
export async function startScanUpload(input: {
  submissionId: string
  orderId: string
  mime: string
  bytes: number
}): Promise<StartScanResult> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { submissionId, orderId, mime, bytes } = input
  if (!isUuid(submissionId) || !isUuid(orderId) || !Number.isInteger(bytes) || bytes <= 0) return { error: BAD_REQUEST_TEXT }
  if (!isScanMime(mime)) return { error: SCAN_TEXT.badType }
  if (bytes > SCAN_MAX_BYTES) return { error: SCAN_TEXT.tooBig }
  return startScan({ submissionId, orderId, mime })
}

/** Step 2: records the stored file and links it to its orders. */
export async function finishScanUpload(input: {
  submissionId: string
  orderIds: string[]
  mime: string
  pageNo: number | null
}): Promise<ScanResult> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { submissionId, orderIds, mime, pageNo } = input
  const badPage = pageNo !== null && (!Number.isInteger(pageNo) || pageNo < 1)
  if (!isUuid(submissionId) || !isIdList(orderIds) || badPage) return { error: BAD_REQUEST_TEXT }
  if (!isScanMime(mime)) return { error: SCAN_TEXT.badType }
  return finishScan(who.actorId, { submissionId, orderIds, mime, pageNo })
}

/** "This scan has more orders": adds orders to a file that is already on one. */
export async function attachScanToOrders(input: { fileId: string; orderIds: string[] }): Promise<ScanResult> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { fileId, orderIds } = input
  if (!isUuid(fileId) || !isIdList(orderIds)) return { error: BAD_REQUEST_TEXT }
  return linkScan(who.actorId, { fileId, orderIds, pageNo: null, also: true })
}

/** "Can't read it", for one order of the file. It cannot be undone. */
export async function markScanUnreadable(input: {
  orderId: string
  fileId: string
  reason: string
}): Promise<ActionResult<{ fileId: string }>> {
  const who = await gateEdit()
  if ('error' in who) return who
  const { orderId, fileId, reason } = input
  if (!isUuid(orderId) || !isUuid(fileId) || typeof reason !== 'string') return { error: BAD_REQUEST_TEXT }
  // read first: the function answers a repeat the same way as the first time
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const supabase = (await createClient()) as any
  const before = await supabase.from('promotion_order_file_links').select('readable').eq('order_id', orderId).eq('file_id', fileId).maybeSingle()
  if (before.error) {
    console.error('[promotion-order] file link not read', { id: orderId, error: before.error })
    return { error: PROMOTION_RETRY_TEXT }
  }
  const res = await callPromotionFunction('mark_promotion_file_unreadable',
    { p_actor: who.actorId, p_file: fileId, p_order: orderId, p_reason: reason }, { id: orderId })
  if (!res.answer) return { error: PROMOTION_RETRY_TEXT, reread: true }
  if (res.answer.result !== 'saved') return promotionFailure('mark_promotion_file_unreadable', res.answer.result)
  if (before.data?.readable !== false) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.promotionOrder.scan_unreadable, resourceType: 'promotion_order', resourceId: orderId,
      metadata: { file_id: fileId },
    })
  }
  revalidatePromotionOrders()
  return { ok: true, data: { fileId } }
}
