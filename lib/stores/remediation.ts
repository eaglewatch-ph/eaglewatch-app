// Single source of truth for "which store fields are tracked for data
// completeness, and what counts as missing". Mirrors lib/detachments/remediation
// for the public.stores master-list table. Pure — no I/O.
import type { Store } from '@/types/master-lists'
import { EMAIL_RE, invalidEmails } from '@/lib/detachments/remediation'

export { EMAIL_RE, invalidEmails }

export type StoreRemediationFieldKey = 'client_email_recipients' | 'remarks'

// The trimmed store shape the remediation page loads.
export type StoreRemediationRow = Pick<
  Store,
  'id' | 'name' | 'client_id' | 'status' | 'client_email_recipients' | 'remarks'
>

export type StoreRemediationField = {
  key: StoreRemediationFieldKey
  label: string
  editor: 'text' | 'email-list'
  isMissing: (row: StoreRemediationRow) => boolean
}

export const STORE_REMEDIATION_FIELDS: StoreRemediationField[] = [
  {
    key: 'client_email_recipients',
    label: 'Client email recipients',
    editor: 'email-list',
    isMissing: (r) => (r.client_email_recipients?.length ?? 0) === 0,
  },
  {
    key: 'remarks',
    label: 'Remarks',
    editor: 'text',
    isMissing: (r) => (r.remarks ?? '').trim().length === 0,
  },
]

export type StoreRemediationPatch = {
  client_email_recipients?: string[]
  remarks?: string | null
}

export function isActiveStore(s: string): boolean {
  return s === 'active'
}

export function storeFieldByKey(key: StoreRemediationFieldKey): StoreRemediationField | undefined {
  return STORE_REMEDIATION_FIELDS.find((f) => f.key === key)
}

// By-site: the missing fields for a row.
// Inactive stores are never flagged as missing data — return [].
export function storeMissingFieldsFor(row: StoreRemediationRow): StoreRemediationField[] {
  if (!isActiveStore(row.status)) return []
  return STORE_REMEDIATION_FIELDS.filter((f) => f.isMissing(row))
}

/** Fraction (0–1) of tracked fields present for a row. Inactive stores score 1. Pure. */
export function storeCompletenessScore(row: StoreRemediationRow): number {
  if (!isActiveStore(row.status)) return 1
  const total = STORE_REMEDIATION_FIELDS.length
  if (total === 0) return 1
  return (total - storeMissingFieldsFor(row).length) / total
}

/** True when an active row is missing ≥1 tracked field. */
export function storeHasDataGap(row: StoreRemediationRow): boolean {
  return storeMissingFieldsFor(row).length > 0
}

export function storeHasInvalidClientEmails(row: StoreRemediationRow): boolean {
  const list = row.client_email_recipients ?? []
  return list.length > 0 && invalidEmails(list).length > 0
}

// De-duplicated, sorted union of client_email_recipients across all active
// sibling rows (same non-null client_id, excluding excludeId).
// Returns [] when clientId is null.
export function storeSiblingRecipientUnion(
  rows: StoreRemediationRow[],
  clientId: string | null,
  excludeId: string,
): string[] {
  if (clientId === null) return []
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.id === excludeId) continue
    if (r.client_id !== clientId) continue
    if (!isActiveStore(r.status)) continue
    for (const e of r.client_email_recipients ?? []) {
      const trimmed = e.trim()
      if (trimmed) seen.add(trimmed)
    }
  }
  return Array.from(seen).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

// Validates and normalises a StoreRemediationPatch. Returns { update } on
// success or { error } on validation failure. Pure — no I/O.
export function validateStorePatch(
  patch: StoreRemediationPatch,
): { update: Record<string, unknown> } | { error: string } {
  const update: Record<string, unknown> = {}

  if (patch.client_email_recipients !== undefined) {
    const list = patch.client_email_recipients.map((e) => e.trim()).filter(Boolean)
    // Deduplicate while preserving first-seen order
    const deduped = Array.from(new Set(list))
    const bad = deduped.filter((e) => !EMAIL_RE.test(e))
    if (bad.length) return { error: `Not a valid email: ${bad.join(', ')}` }
    update.client_email_recipients = deduped
  }

  if ('remarks' in patch) {
    const v = (patch.remarks ?? '').toString().trim()
    update.remarks = v.length ? v : null
  }

  if (Object.keys(update).length === 0) return { error: 'Nothing to update' }
  return { update }
}
