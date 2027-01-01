// What the two PDF routes of saved promotion orders answer with. No authorization here: each route checks first.
import { renderToBuffer } from '@react-pdf/renderer'
import { NextResponse } from 'next/server'
import type { CoverData } from '@/lib/promotion-order/pdf/CoverSheet'
import PromotionOrderPack from '@/lib/promotion-order/pdf/PromotionOrderPack'
import type { SavedOrder } from '@/lib/promotion-order/types'

const NO_STORE = { 'Cache-Control': 'no-store' }

export const pdfNotFound = () => new NextResponse('Not found', { status: 404, headers: NO_STORE })

/** Shown in the browser; `filename` is what a download is called. */
export async function packResponse(orders: SavedOrder[], filename: string, cover?: CoverData): Promise<NextResponse> {
  const buffer = await renderToBuffer(<PromotionOrderPack cover={cover} orders={orders} />)
  return new NextResponse(new Uint8Array(buffer), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename}"`, ...NO_STORE },
  })
}
