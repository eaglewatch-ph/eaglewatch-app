// The Undo record's shape. mcdo_import_commit builds it inside the commit transaction and mcdo_import_revert applies it (one transaction each); the
// app only reads it (the reference check, the held-send re-check, the linked-detachment count).

/** The values of one existing store BEFORE the import (every column an import can write). */
export type StoreBefore = {
  id: string
  store_code: string
  store_name: string
  region: string | null
  pc: string | null
  om_name: string | null; om_phone: string | null; om_email: string | null
  oc_name: string | null; oc_phone: string | null; oc_email: string | null
  rgm_name: string | null; rgm_contact: string | null; rgm_email: string | null
  closed_at: string | null
  manually_edited: boolean
  source_quarter: string | null
  last_imported_at: string | null
  updated_at: string | null
}

/** A detachment whose `store_code` copy a recode moved. `store_code` is the value it held BEFORE the commit. `store_id` is the store that was recoded;
 *  absent on entries written before it existed. */
export type DetachmentBefore = { id: string; store_code: string | null; store_id?: string }

export type PreImage = {
  version: 1
  // ids of rows the import INSERTed (deleted on Undo)
  inserted: string[]
  updated: StoreBefore[]  // prior state of every EXISTING row the commit wrote
  /** Detachments whose store_code copy followed a recode. Absent on old imports: read it as []. */
  detachments?: DetachmentBefore[]
  /** When the commit ran (ISO). */
  firstAttemptAt?: string
  // The fields below are LEGACY ROWS ONLY: the multi-request commit of the old app wrote them; nothing writes them now. Undo ignores them. They stay in the
  // type so an old row still reads.
  /** Legacy rows only; nothing writes it. Store ids each bucket really wrote. */
  applied?: Record<string, string[]>
  /** Legacy rows only; nothing writes it. Set sizes of `applied`. */
  appliedCounts?: Record<string, number>
  /** Legacy rows only; nothing writes it. Store ids an attempt wrote or may have written. */
  changed?: string[]
  /** Legacy rows only; nothing writes it. What an attempt planned to write. */
  intended?: { at: string; stores: string[]; detachments: string[] }[]
  /** Legacy rows only; nothing writes it. */
  detachmentsMoved?: string[]
  /** Legacy rows only; nothing writes it. */
  carriedFrom?: string[]
  /** Legacy rows only; nothing writes it. */
  supersededBy?: string
}
