// Pure — apply a single in-preview revision (edit / remove / rescue) to the
// parsed rows + parser warnings of an in-flight import. No I/O.
import { coalesce, dedupeByKey } from './normalize'
import { storeKey, type NormalizedStoreRow, type ParseWarning } from './types'

export type RevisionOp =
  | { type: 'edit'; key: string; patch: Partial<NormalizedStoreRow> }
  | { type: 'remove'; key: string }
  | { type: 'rescue'; warningIndex: number; row: Partial<NormalizedStoreRow> }
  /** Import this FILE row (by storeKey) as a new store instead of pairing it with a recoded /
   *  renamed existing one — or, with on:false, put the pairing back. */
  | { type: 'asNew'; key: string; on: boolean }

export type RevisionResult =
  | { rows: NormalizedStoreRow[]; warnings: ParseWarning[]; revisedKeys: string[]; forceNewKeys: string[] }
  | { error: string }

// Coalesce every field of a (partial) row into a full NormalizedStoreRow.
function normalizeRow(input: Partial<NormalizedStoreRow>): NormalizedStoreRow {
  const out: NormalizedStoreRow = {
    store_code: coalesce(input.store_code) ?? '',
    store_name: coalesce(input.store_name) ?? '',
    region: coalesce(input.region), pc: coalesce(input.pc),
    om_name: coalesce(input.om_name), om_phone: coalesce(input.om_phone), om_email: coalesce(input.om_email),
    oc_name: coalesce(input.oc_name), oc_phone: coalesce(input.oc_phone), oc_email: coalesce(input.oc_email),
    rgm_name: coalesce(input.rgm_name), rgm_contact: coalesce(input.rgm_contact), rgm_email: coalesce(input.rgm_email),
  }
  return out
}

function hasIdentity(r: NormalizedStoreRow): boolean {
  return r.store_code.trim().length > 0 && r.store_name.trim().length > 0
}

export function applyRevision(
  rows: NormalizedStoreRow[],
  warnings: ParseWarning[],
  op: RevisionOp,
  forceNewKeys: readonly string[] = [],
): RevisionResult {
  let next = [...rows]
  let nextWarnings = [...warnings]
  let revisedKeys: string[] = []
  let forced = [...forceNewKeys]

  if (op.type === 'edit') {
    const idx = next.findIndex((r) => storeKey(r.store_code, r.store_name) === op.key)
    if (idx === -1) return { error: 'That row is no longer in the import.' }
    const revised = normalizeRow({ ...next[idx], ...op.patch })
    if (!hasIdentity(revised)) return { error: 'Store code and store name are required.' }
    next[idx] = revised
    revisedKeys = [storeKey(revised.store_code, revised.store_name)]
  } else if (op.type === 'remove') {
    const idx = next.findIndex((r) => storeKey(r.store_code, r.store_name) === op.key)
    if (idx === -1) return { error: 'That row is no longer in the import.' }
    next.splice(idx, 1)
    revisedKeys = []
  } else if (op.type === 'asNew') {
    if (!next.some((r) => storeKey(r.store_code, r.store_name) === op.key)) return { error: 'That row is no longer in the import.' }
    forced = forced.filter((k) => k !== op.key)
    if (op.on) forced.push(op.key)
    revisedKeys = [op.key]
  } else {
    // rescue
    if (!Number.isInteger(op.warningIndex) || op.warningIndex < 0 || op.warningIndex >= nextWarnings.length) {
      return { error: 'That warning is no longer available.' }
    }
    const revived = normalizeRow(op.row)
    if (!hasIdentity(revived)) return { error: 'Store code and store name are required.' }
    next.push(revived)
    nextWarnings = nextWarnings.filter((_, i) => i !== op.warningIndex)
    revisedKeys = [storeKey(revived.store_code, revived.store_name)]
  }

  // Absorb any collisions an edit/rescue created: the FIRST row wins, and the dropped row (a rescued one lands last) is
  // named in a visible warning, so the admin sees that it did not make it into the import.
  const { rows: deduped, warnings: dropped } = dedupeByKey(next, 'revise')
  // A forced key only means something while a file row still carries it (an edit that re-keys a
  // row, a removal or a dedupe drops it).
  const present = new Set(deduped.map((r) => storeKey(r.store_code, r.store_name)))
  return { rows: deduped, warnings: [...nextWarnings, ...dropped], revisedKeys, forceNewKeys: [...new Set(forced)].filter((k) => present.has(k)) }
}
