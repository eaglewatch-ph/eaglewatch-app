// The answers of the promotion order writes: their shapes, and the fixed text for each result word of the database functions.
// Pure, safe to import in the browser. The words mirror supabase/migrations/20270416100100_promotion_order_functions.sql and
// 20270416100200_promotion_order_papers.sql: change one, change both.
import type { WriteFailure } from '@/lib/ui/use-record-write'
import type { DraftSet } from '../types'

export interface SavedRef { id: string; number: string | null }

export type ActionResult<T> = { ok: true; data: T } | WriteFailure

/** `changed`: the sheet the user saw is not what would be saved now; `data` is the sheet as it is now.
 *  `saved_before`: an earlier try of this save went through with another date or other detachments. */
export type SaveOrdersResult =
  | { ok: true; data: { requestKey: string; orders: SavedRef[] } }
  | { error: string; code: 'changed'; data: DraftSet }
  | { error: string; code: 'saved_before' }
  | { error: string; code?: undefined }

/** `data` is there when the same file is already on other orders. */
export type ScanResult =
  | { ok: true; data: { fileId: string; repeat: boolean } }
  | (WriteFailure & { data?: { fileId: string; orders: SavedRef[] } })

/** `token` null: the file of this upload is already stored, go straight to finish. */
export type StartScanResult = ActionResult<{ path: string; token: string | null }>

/** Every word each function can answer, other than the ones that mean it did what was asked. */
export interface PromotionRefusalWords {
  create_promotion_orders: 'site_closed' | 'date_too_early' | 'date_too_late' | 'changed' | 'busy'
  cancel_promotion_order: 'already_cancelled' | 'stale' | 'reason_needed' | 'not_found' | 'busy'
  waive_promotion_change: 'changed' | 'reason_needed' | 'busy'
  save_promotion_signatures: 'cancelled' | 'stale' | 'future' | 'not_found' | 'busy'
  add_promotion_file: 'busy'
  attach_promotion_file: 'cancelled' | 'unreadable' | 'not_found' | 'busy'
  mark_promotion_file_unreadable: 'cancelled' | 'reason_needed' | 'not_found' | 'taken' | 'busy'
}
export type PromotionFunction = keyof PromotionRefusalWords

/** For an answer this file does not know, and for a database error (never the error's own text). */
export const PROMOTION_RETRY_TEXT = 'Something went wrong. Reload the page, check what is saved, and try again.'
/** A save of new orders keeps its request key, so pressing Save again is always safe. */
export const SAVE_RETRY_TEXT = 'Something went wrong. Press Save again; it will not make a second order.'
export const SAVE_BUSY_TEXT = 'Your first try may still be running. Press Save again in a moment; it will not make a second order.'
export const SAVE_CHANGED_TEXT = 'Not saved. Something on the order changed since you looked. Check the sheet and press Save again.'
export const BAD_REQUEST_TEXT = 'Something is missing from this request. Reload the page and try again.'
export const SHEET_LOAD_TEXT = 'Could not load the sheet. Try again.'
export const NOTHING_TO_WAIVE_TEXT = 'Nothing is different from this order, so there is nothing to record.'

export const SCAN_TEXT = {
  badType: 'Upload a PDF, JPG, PNG or WEBP file.',
  tooBig: 'This file is too large. A PDF can be up to 10 MB and a picture up to 3 MB.',
  picture: 'Could not process this picture. Take it again as a JPEG.',
  upload: 'Upload failed. Check your connection and try again.',
  missing: 'The file did not arrive. Upload it again.',
  retry: 'Could not attach the file. Upload it again.',
} as const

const BUSY = 'Not saved. Someone else is saving. Try again in a moment.'
const GONE = 'Not saved. This order was not found. Reload the page.'

const TEXTS: { [F in PromotionFunction]: Record<PromotionRefusalWords[F], string> } = {
  create_promotion_orders: {
    site_closed: 'Not saved. This detachment is closed now. Reload the page.',
    date_too_early: 'Not saved. The order date is before the date of the newest order for this detachment. Choose a later date.',
    date_too_late: 'Not saved. The order date is more than 31 days ahead. Choose an earlier date.',
    changed: SAVE_CHANGED_TEXT,
    busy: SAVE_BUSY_TEXT,
  },
  cancel_promotion_order: {
    already_cancelled: 'This order is already cancelled.',
    stale: 'Not cancelled. This order changed since you opened the page. Reload the page and check it.',
    reason_needed: 'Not cancelled. Give a reason.',
    not_found: 'Not cancelled. This order was not found. Reload the page.',
    busy: 'Not cancelled. Someone else is saving. Try again in a moment.',
  },
  waive_promotion_change: {
    changed: 'Not saved. This detachment changed since you looked. Check what changed and try again.',
    reason_needed: 'Not saved. Give a reason.',
    busy: BUSY,
  },
  save_promotion_signatures: {
    cancelled: 'Not saved. This order is cancelled.',
    stale: 'Not saved. This order changed since you opened the page. Reload the page and check it.',
    future: 'Not saved. A date cannot be after today.',
    not_found: GONE,
    busy: BUSY,
  },
  add_promotion_file: {
    busy: 'Not attached yet. Someone else is saving. Upload it again in a moment.',
  },
  attach_promotion_file: {
    cancelled: 'Not attached. One of these orders is cancelled.',
    unreadable: 'Not attached. This file was marked as one that cannot be read for this order. Upload a new scan.',
    not_found: 'Not attached. The file or the order was not found. Reload the page.',
    busy: 'Not attached yet. Someone else is saving. Try again in a moment.',
  },
  mark_promotion_file_unreadable: {
    cancelled: 'Not saved. This order is cancelled.',
    reason_needed: 'Not saved. Give a reason.',
    not_found: 'Not saved. This file is not on this order. Reload the page.',
    taken: 'Not saved. Open the order this file is on to mark it.',
    busy: BUSY,
  },
}

/** Words after which what is on screen is no longer what is saved. */
const REREAD = new Set(['site_closed', 'changed', 'already_cancelled', 'stale', 'not_found', 'cancelled', 'unreadable', 'taken'])

/** The failure for an answer that is not the one asked for. */
export function promotionFailure(fn: PromotionFunction, result: unknown): WriteFailure {
  const texts: Record<string, string> = TEXTS[fn]
  if (typeof result !== 'string' || !Object.hasOwn(texts, result)) return { error: PROMOTION_RETRY_TEXT, reread: true }
  return REREAD.has(result) ? { error: texts[result], reread: true } : { error: texts[result] }
}

export function savedBeforeText(orders: SavedRef[]): string {
  const numbers = orders.flatMap((o) => (o.number ? [o.number] : [])).join(', ')
  const word = orders.length === 1 ? 'order' : 'orders'
  return `Your first save went through as ${word} ${numbers}, without your latest changes. Saving again makes a new order.`
}

/** "This file is already on PO-2027-0001." A paper order has no number. */
export function alreadyOnText(orders: { number: string | null }[]): string {
  const names: string[] = orders.flatMap((o) => (o.number ? [o.number] : []))
  if (names.length < orders.length) names.push('a typed-in paper order')
  return `This file is already on ${names.join(', ')}.`
}
