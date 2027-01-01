// The browser side of a signed-copy upload: shrink a picture, put the file into the bucket through a signed address, then
// let the server record and link it. Keep one submission id per picked file and pass it again on a retry. A server call
// that never answers rejects, as any server action does.
import { finishScanUpload, startScanUpload } from '@/app/dashboard/admin/materials/promotion-order/actions'
import { DOCUMENT_SCAN_COMPRESSION, compressImage } from '@/lib/compress-image'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { createClient } from '@/lib/supabase/client'
import { SCAN_TEXT, type ScanResult } from './server/results'
import { SCAN_BUCKET, SCAN_MAX_BYTES, SCAN_PICTURE_MAX_BYTES, isAlreadyThere, sniffScanMime } from './upload-rules'

export async function uploadSignedCopy(input: {
  file: File
  submissionId: string
  /** One order, or several on the same scan. */
  orderIds: string[]
  pageNo: number | null
}): Promise<ScanResult> {
  const { file, submissionId, orderIds, pageNo } = input
  let ready: File
  try {
    // anything that is not a picture comes back as it is
    ready = await compressImage(file, DOCUMENT_SCAN_COMPRESSION)
  } catch {
    return { error: SCAN_TEXT.picture }
  }
  const mime = sniffScanMime(new Uint8Array(await ready.slice(0, 12).arrayBuffer()))
  if (!mime) return { error: SCAN_TEXT.badType }
  if (ready.size > (mime === 'application/pdf' ? SCAN_MAX_BYTES : SCAN_PICTURE_MAX_BYTES)) return { error: SCAN_TEXT.tooBig }

  const start = await startScanUpload({ submissionId, orderId: orderIds[0], mime, bytes: ready.size })
  if (!('ok' in start)) return start
  const { path, token } = start.data
  if (token) {
    const { error } = await createClient().storage.from(SCAN_BUCKET).uploadToSignedUrl(path, token, ready, { contentType: mime })
    if (error && !isAlreadyThere(error)) {
      addBreadcrumbLazy('action.rejected', 'promotion-order:scan-upload')
      return { error: SCAN_TEXT.upload }
    }
  }
  return finishScanUpload({ submissionId, orderIds, mime, pageNo })
}
