// lib/mcdo-stores/import/notices.ts
// Pure: what one committed McDo import owes its readers (#3152). `buildImportNotices` turns the plan the commit was built from into a small, versioned fact record;
// mcdo_import_commit stores it on the import row INSIDE the commit transaction, and notice-outbox.ts delivers it afterwards (the Confirm that landed, or the mcdo-form-send
// cron after a lost answer or a stopped server). Nothing here sends anything or reads the database: server-import-free.
import type { ImportPlan, ConflictDecision, ExistingStore, ImportField } from './types'
import { IMPORT_FIELD_LABELS } from './types'
import { collectContactChanges } from './contact-changes'

/** One contact notice item. `detachmentId` only GROUPS the stores as they were linked at the commit (it makes the item); the audience is each store's CURRENT post, read when the notice is delivered
 *  (as the closed-store notice does, #2967: a relink since the commit must not send the notice to the old post's supervisors). */
export type ContactNotice = { detachmentId: string; stores: { storeId: string; storeCode: string; storeName: string; fields: ImportField[] }[] }

/** V1 skeleton, mirrored by the 22023 check in mcdo_import_commit (object, v = 1, quarter a string, four arrays, and every element of each in the exact shape readImportNotices reads). */
export type ImportNoticesV1 = {
  v: 1
  quarter: string
  /** SA contact-change notice per detachment whose linked store had RGM/OM/OC changes. */
  contact: ContactNotice[]
  /** The ids of the stores this import closed. Their CURRENT post is read when the notice is delivered (#2967: a relink after the plan was read must not name the old post). */
  closed: string[]
  droppedColumns: { field: ImportField; blanked: number; alsoMissingLastImport: boolean }[]
  layoutSuspect: { sheet: string; storeCount: number }[]
}

/** One thing the outbox delivers, identified by its position in `noticeList`. */
export type NoticeItem =
  | { kind: 'layout_suspect' }
  | { kind: 'dropped_columns' }
  | { kind: 'closed' }
  | { kind: 'contact'; group: ContactNotice }

/** From the SAME inputs the four commit notices used to read (the plan, the operator's decisions and the stores as read for the commit). */
export function buildImportNotices(plan: ImportPlan, decisions: ConflictDecision[], existing: ExistingStore[], quarter: string): ImportNoticesV1 {
  const storeDetachmentId = new Map<string, string | null>(existing.map((e) => [e.id, e.detachment_id ?? null]))
  return {
    v: 1,
    quarter,
    contact: collectContactChanges(plan, decisions, storeDetachmentId).map((g) => ({
      detachmentId: g.detachmentId,
      stores: g.stores.map((s) => ({ storeId: s.storeId, storeCode: s.storeCode, storeName: s.storeName, fields: s.changes.map((c) => c.field) })),
    })),
    closed: plan.closed.map((c) => c.id),
    droppedColumns: plan.columnBlanking.filter((c) => c.status === 'absent').map((c) => ({ field: c.field, blanked: c.blanked, alsoMissingLastImport: c.alsoMissingLastImport })),
    layoutSuspect: plan.layoutSuspectSheets.map((s) => ({ sheet: s.sheet, storeCount: s.storeCount })),
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isStr = (x: unknown): x is string => typeof x === 'string'
const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0
const isField = (x: unknown): x is ImportField => isStr(x) && Object.prototype.hasOwnProperty.call(IMPORT_FIELD_LABELS, x)
const arrayOf = <T>(x: unknown, ok: (e: unknown) => e is T): T[] | null => (Array.isArray(x) && x.every(ok) ? (x as T[]) : null)

/** Strict reader: null unless EVERY element has the exact V1 shape (a half-valid record would render a wrong or empty notice). */
export function readImportNotices(raw: unknown): ImportNoticesV1 | null {
  if (!isObj(raw) || raw.v !== 1 || !isStr(raw.quarter)) return null
  const contact = arrayOf(raw.contact, (g): g is ContactNotice =>
    isObj(g) && isStr(g.detachmentId) && Array.isArray(g.stores) && g.stores.length > 0
    && g.stores.every((s) => isObj(s) && isStr(s.storeId) && isStr(s.storeCode) && isStr(s.storeName) && Array.isArray(s.fields) && s.fields.length > 0 && s.fields.every(isField)))
  const closed = arrayOf(raw.closed, isStr)
  const droppedColumns = arrayOf(raw.droppedColumns, (c): c is ImportNoticesV1['droppedColumns'][number] =>
    isObj(c) && isField(c.field) && isCount(c.blanked) && typeof c.alsoMissingLastImport === 'boolean')
  const layoutSuspect = arrayOf(raw.layoutSuspect, (s): s is ImportNoticesV1['layoutSuspect'][number] => isObj(s) && isStr(s.sheet) && isCount(s.storeCount))
  if (!contact || !closed || !droppedColumns || !layoutSuspect) return null
  return { v: 1, quarter: raw.quarter, contact, closed, droppedColumns, layoutSuspect }
}

/** The fixed delivery order: layout-suspect, dropped-column, closed-store, then one contact notice per detachment in array order. The item's index in this list is what the outbox records. */
export function noticeList(n: ImportNoticesV1): NoticeItem[] {
  return [
    ...(n.layoutSuspect.length > 0 ? [{ kind: 'layout_suspect' } as const] : []),
    ...(n.droppedColumns.length > 0 ? [{ kind: 'dropped_columns' } as const] : []),
    ...(n.closed.length > 0 ? [{ kind: 'closed' } as const] : []),
    ...n.contact.map((group) => ({ kind: 'contact', group }) as const),
  ]
}
