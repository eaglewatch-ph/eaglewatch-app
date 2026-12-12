// Pure core for "an import changed a store: which detachments' held UIRs need a re-check".
// No server imports, safe for tests. The server action turns the ids into invalidate_mcdo_sends calls.
import type { ConflictDecision, ExistingStore, ImportPlan } from './types'
import type { StoreBefore } from './revert'

// Store data the McDo form needs (store name, region, PC, RGM) plus closed_at. Everything else an import can
// change (OM / OC contacts) does not move any hold. store_code is part of the send's store hash too, but it is not an editable import field:
// a recode is tracked apart (`recode` on a plan row, a differing live store_code on undo) and releases the same way.
export const RELEASE_FIELDS = ['store_name', 'region', 'pc', 'rgm_name', 'rgm_contact', 'rgm_email'] as const
const RELEASE_SET = new Set<string>(RELEASE_FIELDS)

/** Detachment ids (store's CURRENT link) of every existing store a commit changes in a way the McDo form cares about. */
export function commitReleaseDetachmentIds(
  plan: ImportPlan, existing: ExistingStore[], decisions: ConflictDecision[],
): string[] {
  const byId = new Map(existing.map((e) => [e.id, e]))
  const takeByKey = new Map(decisions.map((d) => [d.key, d.take]))
  const storeIds = new Set<string>()
  for (const r of plan.reopened) storeIds.add(r.id) // closed_at cleared (a recode on it is covered by the same entry)
  for (const c of plan.closed) storeIds.add(c.id)   // closed_at set
  for (const c of plan.changedClean) {
    if (c.reopen || c.recode || c.changes.some((f) => RELEASE_SET.has(f.field))) storeIds.add(c.id)
  }
  for (const c of plan.changedConflict) {
    // keep-mine only clears closed_at and writes a recode (identity, written for both choices); take-file also applies the field changes.
    const takeFile = (takeByKey.get(c.key) ?? 'mine') === 'file'
    if (c.reopen || c.recode || (takeFile && c.changes.some((f) => RELEASE_SET.has(f.field)))) storeIds.add(c.id)
  }
  const out = new Set<string>()
  for (const id of storeIds) {
    const det = byId.get(id)?.detachment_id
    if (det) out.add(det)
  }
  return [...out]
}

type Current = Pick<StoreBefore, 'id' | 'store_code' | 'closed_at' | 'store_name' | 'region' | 'pc' | 'rgm_name' | 'rgm_contact' | 'rgm_email'> & { detachment_id: string | null }

/** Detachment ids of stores whose release-relevant values differ between their live row and the pre-import image. */
export function revertReleaseDetachmentIds(current: Current[], pre: StoreBefore[]): string[] {
  const before = new Map(pre.map((b) => [b.id, b]))
  const out = new Set<string>()
  for (const cur of current) {
    const b = before.get(cur.id)
    if (!b || !cur.detachment_id) continue
    const changed = cur.closed_at !== b.closed_at || cur.store_code !== b.store_code || RELEASE_FIELDS.some((f) => cur[f] !== b[f])
    if (changed) out.add(cur.detachment_id)
  }
  return [...out]
}
