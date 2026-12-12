// lib/mcdo-stores/import/contact-changes.ts
// Pure: from a committed import plan, collect the stores whose RGM/OM/OC contact
// fields changed, grouped by the store's linked detachment. Unlinked stores (no
// detachment) are dropped — there is no SA to notify. Server-import-free.
import type { ImportPlan, FieldChange, ImportField, ConflictDecision } from './types'
import { IMPORT_FIELD_LABELS } from './types'

// The client-contact fields the SA cares about (RGM/OM/OC name/phone/email).
export const CONTACT_FIELDS: ReadonlySet<ImportField> = new Set<ImportField>([
  'rgm_name', 'rgm_contact', 'rgm_email',
  'om_name', 'om_phone', 'om_email',
  'oc_name', 'oc_phone', 'oc_email',
])

export type StoreContactChange = { storeId: string; storeCode: string; storeName: string; changes: FieldChange[] }
export type DetachmentContactChanges = { detachmentId: string; stores: StoreContactChange[] }

type ChangedLike = { key: string; id: string; row: { store_code: string; store_name: string }; changes: FieldChange[] }

/**
 * @param decisions          conflict decisions from the commit (take 'mine'|'file')
 * @param storeDetachmentId  store id → linked detachment id (null when unlinked)
 */
export function collectContactChanges(
  plan: ImportPlan,
  decisions: ConflictDecision[],
  storeDetachmentId: Map<string, string | null>,
): DetachmentContactChanges[] {
  const decisionByKey = new Map(decisions.map((d) => [d.key, d.take]))
  const rows: ChangedLike[] = [
    ...plan.changedClean,
    ...plan.reopened,
    ...plan.changedConflict.filter((c) => decisionByKey.get(c.key) === 'file'),
  ]

  const byDet = new Map<string, StoreContactChange[]>()
  for (const r of rows) {
    const contactChanges = r.changes.filter((c) => CONTACT_FIELDS.has(c.field))
    if (contactChanges.length === 0) continue
    const detId = storeDetachmentId.get(r.id) ?? null
    if (!detId) continue
    const entry: StoreContactChange = { storeId: r.id, storeCode: r.row.store_code, storeName: r.row.store_name, changes: contactChanges }
    const arr = byDet.get(detId)
    if (arr) arr.push(entry); else byDet.set(detId, [entry])
  }

  return [...byDet.entries()].map(([detachmentId, stores]) => ({ detachmentId, stores }))
}

/** One-line human summary of a detachment's contact changes for the notif body. */
export function describeContactChanges(stores: StoreContactChange[]): string {
  return stores
    .map((s) => `${s.storeName} (${s.changes.map((c) => IMPORT_FIELD_LABELS[c.field]).join(', ')})`)
    .join('; ')
}
