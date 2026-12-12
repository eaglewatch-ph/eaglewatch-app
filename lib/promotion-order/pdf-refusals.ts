// Plain-text responses the two PDF routes return instead of a PDF: a failed load (503, retry) and an order with nobody on it
// (422). Same wording as the on-screen sheet, so a tab that opened the download link says what the preview already said.
import { LOAD_FAILED_TEXT, emptyOrderReason, type PromotionOrderData } from './format-pure'

function plainText(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

export const loadFailedResponse = (): Response => plainText(LOAD_FAILED_TEXT, 503)

export const emptyOrderResponse = (data: Pick<PromotionOrderData, 'permanentOutCount'>): Response =>
  plainText(emptyOrderReason(data), 422)
