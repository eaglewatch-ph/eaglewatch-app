// lib/sa-payroll/corrections/fingerprint.ts  (SERVER-ONLY: node:crypto)
import 'server-only'
import { createHash } from 'node:crypto'

/** Canonical text of the SA's sound-offs in the affected windows. SQL twin:
 *  sa_soundoff_fingerprint(p_sa_id, p_ts). id order = uuid text order (lowercase hex, byte-wise),
 *  time = epoch ms (floor), deleted = 0/1. Rows INCLUDE soft-deleted ones.
 *  The input is ALWAYS the canonical row set of the preview (every sound-off of the SA in every
 *  affected window, deleted rows included), never a hypothetical array. */
export function soundoffFingerprint(
  rows: readonly { id: string; submitted_at: string; type: string; status: string | null; deleted_at: string | null }[],
): string {
  const lines = [...rows]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => `${r.id}|${Math.floor(Date.parse(r.submitted_at))}|${r.type}|${r.status ?? ''}|${r.deleted_at ? 1 : 0}`)
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')
}
