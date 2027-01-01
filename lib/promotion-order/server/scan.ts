// The two server halves of a signed-copy upload: the browser puts the file straight into the bucket through a signed
// address, then the server reads it back, records it and links it to its orders. A retry with the same submission id is
// safe at each point. The caller gates first.
import 'server-only'
import { createHash } from 'node:crypto'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { SCAN_BUCKET, SCAN_MAX_BYTES, isAlreadyThere, scanPath, sniffScanMime, type ScanMime } from '../upload-rules'
import { PROMOTION_RETRY_TEXT, SCAN_TEXT, alreadyOnText, promotionFailure, type ScanResult, type StartScanResult } from './results'
import { callPromotionFunction, revalidatePromotionOrders, savedRefs } from './rpc'

export async function startScan(input: { submissionId: string; orderId: string; mime: ScanMime }): Promise<StartScanResult> {
  const { submissionId, orderId, mime } = input
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const supabase = (await createClient()) as any
  const order = await supabase.from('promotion_orders').select('id, state').eq('id', orderId).maybeSingle()
  if (order.error) {
    console.error('[promotion-order] order not read', { id: orderId, error: order.error })
    return { error: PROMOTION_RETRY_TEXT }
  }
  if (!order.data) return promotionFailure('attach_promotion_file', 'not_found')
  if (order.data.state === 'cancelled') return promotionFailure('attach_promotion_file', 'cancelled')

  const path = scanPath(submissionId, mime)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const { data, error } = await (createAdminClient() as any).storage.from(SCAN_BUCKET).createSignedUploadUrl(path)
  if (data?.token) return { ok: true, data: { path, token: data.token } }
  if (isAlreadyThere(error)) return { ok: true, data: { path, token: null } }
  console.error('[promotion-order] upload address not made', { submissionId, error })
  return { error: SCAN_TEXT.upload }
}

/** Removes an uploaded object that no file row names. When in doubt it stays. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
async function removeUnnamed(admin: any, path: string, submissionId: string): Promise<void> {
  const named = await admin.from('promotion_order_files').select('id').eq('path', path).limit(1)
  if (named.error || named.data.length > 0) return
  const { error } = await admin.storage.from(SCAN_BUCKET).remove([path])
  if (error) console.error('[promotion-order] unused upload not removed', { submissionId, error })
}

export async function finishScan(
  actorId: string,
  input: { submissionId: string; orderIds: string[]; mime: ScanMime; pageNo: number | null },
): Promise<ScanResult> {
  const { submissionId, orderIds, mime, pageNo } = input
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const admin = createAdminClient() as any
  const path = scanPath(submissionId, mime)

  const object = await admin.storage.from(SCAN_BUCKET).download(path)
  if (object.error || !object.data) {
    console.error('[promotion-order] upload not read back', { submissionId, error: object.error })
    return { error: SCAN_TEXT.missing }
  }
  const bytes = Buffer.from(await object.data.arrayBuffer())
  const tooBig = bytes.length > SCAN_MAX_BYTES
  if (tooBig || sniffScanMime(bytes) !== mime) {
    await removeUnnamed(admin, path, submissionId)
    return { error: tooBig ? SCAN_TEXT.tooBig : SCAN_TEXT.badType }
  }

  const added = await callPromotionFunction('add_promotion_file', {
    p_actor: actorId, p_submission_id: submissionId, p_path: path,
    p_sha256: createHash('sha256').update(bytes).digest('hex'), p_mime: mime, p_bytes: bytes.length,
  }, { id: submissionId })
  if (!added.answer) {
    // 22023 is raised before any write. Any other error, or no answer, may have recorded the file.
    if (added.code === '22023') await removeUnnamed(admin, path, submissionId)
    return { error: SCAN_TEXT.retry }
  }
  const { result, file_id: fileId, orders } = added.answer
  if (result === 'duplicate') {
    await removeUnnamed(admin, path, submissionId)
    const on = savedRefs(orders)
    // The same file stored earlier and still on no order is linked below, as if it were this upload.
    if (fileId && on.length > 0) return { error: alreadyOnText(on), reread: true, data: { fileId, orders: on } }
  } else if (result !== 'saved') {
    return promotionFailure('add_promotion_file', result)
  }
  if (!fileId) return { error: SCAN_TEXT.retry }
  return linkScan(actorId, { fileId, orderIds, pageNo, also: false })
}

/** Links a stored file to orders. `also`: the file is already on an order and the user adds more, on purpose. */
export async function linkScan(
  actorId: string,
  input: { fileId: string; orderIds: string[]; pageNo: number | null; also: boolean },
): Promise<ScanResult> {
  const { fileId, orderIds, pageNo, also } = input
  const res = await callPromotionFunction('attach_promotion_file',
    { p_actor: actorId, p_file: fileId, p_orders: orderIds, p_page_no: pageNo, p_also: also }, { id: orderIds[0] })
  if (!res.answer) return { error: also ? PROMOTION_RETRY_TEXT : SCAN_TEXT.retry, reread: true }
  const { result, repeat, orders } = res.answer
  if (result === 'taken') {
    const on = savedRefs(orders)
    return { error: alreadyOnText(on), reread: true, data: { fileId, orders: on } }
  }
  if (result !== 'saved') return promotionFailure('attach_promotion_file', result)
  if (!repeat) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.promotionOrder.scan_attach, resourceType: 'promotion_order', resourceId: orderIds[0],
      metadata: { file_id: fileId, order_ids: orderIds },
    })
  }
  revalidatePromotionOrders()
  return { ok: true, data: { fileId, repeat: repeat === true } }
}
