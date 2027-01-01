// GET: opens one signed copy of one order. The file has to be linked to THAT order; then the browser is sent to a signed
// address that works for 300 seconds.
import { NextResponse } from 'next/server'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { SCAN_BUCKET } from '@/lib/promotion-order/upload-rules'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'

const NO_STORE = { 'Cache-Control': 'no-store' }
const SIGNED_URL_TTL_S = 300

const refuse = (status: 404 | 500) =>
  new NextResponse(status === 404 ? 'Not found' : 'Could not open the file. Close this tab and try again.', { status, headers: NO_STORE })

// authz-ok: delegates to requirePromotionOrderView in lib/promotion-order/access.ts (admin with view of Clients or HR), first line of the handler
export async function GET(_req: Request, { params }: { params: Promise<{ orderId: string; fileId: string }> }): Promise<Response> {
  await requirePromotionOrderView()
  const { orderId, fileId } = await params
  if (!isUuid(orderId) || !isUuid(fileId)) return refuse(404)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  const supabase = (await createClient()) as any
  const link = await supabase.from('promotion_order_file_links')
    .select('id, promotion_order_files!file_id(path)').eq('order_id', orderId).eq('file_id', fileId).maybeSingle()
  if (link.error) {
    console.error('[promotion-order] file link not read', { id: orderId, error: link.error })
    return refuse(500)
  }
  if (!link.data) return refuse(404)

  const { data, error } = await createAdminClient().storage.from(SCAN_BUCKET)
    .createSignedUrl(link.data.promotion_order_files.path, SIGNED_URL_TTL_S)
  if (error || !data?.signedUrl) {
    console.error('[promotion-order] signed address not made', { id: orderId, error })
    return refuse(500)
  }
  return NextResponse.redirect(data.signedUrl, { status: 302, headers: NO_STORE })
}
