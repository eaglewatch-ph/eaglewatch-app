// lib/employees/checklist-201.ts
// Pure: the 201 Files checklist of one employee. Every applicable active document type is a row (a missing one reads "Not on file"),
// split into the Expiring and Non-expiring tables in the catalog's sort order; a record whose type is not listed (inactive type, a type
// that does not apply to this person, the resignation letter) goes to "Other records" so nothing on file disappears from the tab.
// `today` is the PHT day key, passed in (invariant #5): this module never reads the clock.

import { addMonthsPHT } from '@/lib/datetime/pht'
import { appliesToEmployee } from '@/lib/employees/missing-docs'
import { daysBetween, RESIGNATION_LETTER_DOC_KEY, SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import type { DocumentRecord } from '@/lib/employees/documents'
import type { DocumentType } from '@/lib/employees/document-types'

/** A document is "expiring soon" within this many days of its expiry (the same edge as the days-to-expiry chip's "critical"). */
export const CHECKLIST_EXPIRING_SOON_DAYS = 30

export type ChecklistStatus = 'not_on_file' | 'expired' | 'expiring_soon' | 'valid' | 'on_file'

export type ChecklistRow = {
  type: DocumentType
  /** The employee's record of this type (one per type), or null = "Not on file". */
  record: DocumentRecord | null
  /** A scan is attached to the record: only then can it be viewed or ticked for the combined PDF. */
  hasFile: boolean
  /** The attached scan was made for an earlier version of the details (the copy status' "old"). */
  oldScan: boolean
  status: ChecklistStatus
  /** The date the status is read from: the record's expiry (for the Security License the employee's licence date when the record has none). */
  expiryDate: string | null
  /** Whole days from today to the expiry (negative = expired); null without a date. */
  daysLeft: number | null
  /** Plain-English status for the Status column. */
  statusText: string
}

export type ChecklistCounts = {
  /** Listed rows with a record. */
  onFile: number
  /** Listed rows (both tables). */
  total: number
  expired: number
  /** Not yet expired, expiring from today to the end of this PHT month. */
  dueThisMonth: number
}

export type Checklist201 = {
  expiring: ChecklistRow[]
  nonExpiring: ChecklistRow[]
  /** Records no row shows: nothing may vanish from the tab. */
  other: Array<{ record: DocumentRecord; typeLabel: string }>
  counts: ChecklistCounts
}

export type ChecklistFacts = {
  /** The employee has a detachment_supervisors row (the "supervisor" applies-to). */
  isSupervisor: boolean
  /** employees.license_expiry_date: the Security License row reads it when its record has no date. */
  licenseExpiry?: string | null
  /** employees.license_generation; undefined = unknown (a Security License scan is then never called old). */
  licenseGeneration?: string | null
}

/**
 * The copy status' soft_state 'old' (doc201_copy_rows): a scan stamped for another version than the current one. An unstamped scan is
 * "unverified", not old. The Security License is stamped with the licence token, every other type with the record's generation.
 */
export function isOldScan(
  r: Pick<DocumentRecord, 'file_path' | 'generation' | 'file_generation' | 'file_license_generation'>,
  isLicense: boolean,
  licenseGeneration: string | null | undefined,
): boolean {
  if (!r.file_path) return false
  if (isLicense) return !!r.file_license_generation && licenseGeneration !== undefined && r.file_license_generation !== licenseGeneration
  return !!r.file_generation && !!r.generation && r.file_generation !== r.generation
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`

/** Whole calendar months from today up to the expiry (>= 0 for a future expiry). */
function monthsLeft(today: string, expiry: string): number {
  let m = 0
  while (m < 600 && addMonthsPHT(today, m + 1) <= expiry) m += 1
  return m
}

export function checklistStatus(expiry: string | null, today: string): { status: ChecklistStatus; daysLeft: number | null; text: string } {
  if (!expiry) return { status: 'on_file', daysLeft: null, text: 'On file' }
  const d = daysBetween(today, expiry)
  if (d < 0) return { status: 'expired', daysLeft: d, text: `Expired ${plural(-d, 'day')} ago` }
  if (d === 0) return { status: 'expiring_soon', daysLeft: d, text: 'Expires today' }
  if (d <= CHECKLIST_EXPIRING_SOON_DAYS) return { status: 'expiring_soon', daysLeft: d, text: `Expiring soon: ${plural(d, 'day')} left` }
  const months = monthsLeft(today, expiry)
  return { status: 'valid', daysLeft: d, text: months >= 2 ? `${plural(months, 'month')} left` : `${plural(d, 'day')} left` }
}

export function buildChecklist201(
  types: DocumentType[],
  records: DocumentRecord[],
  facts: ChecklistFacts,
  today: string,
): Checklist201 {
  const recordByType = new Map(records.map((r) => [r.document_type_id, r]))
  const emp = { id: '', isSupervisor: facts.isSupervisor, detachmentId: null }
  const sorted = [...types].sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label))
  const listedTypeIds = new Set<string>()
  const expiring: ChecklistRow[] = []
  const nonExpiring: ChecklistRow[] = []

  for (const t of sorted) {
    // The resignation letter's date is the last working day, not an expiry: it is not a paper every guard should hold.
    if (!t.is_active || t.key === RESIGNATION_LETTER_DOC_KEY) continue
    const record = recordByType.get(t.id) ?? null
    // 'armed' has no signal on the employee yet: a firearms licence record is itself the proof, so it lists the row.
    const applies = appliesToEmployee({ id: t.id, key: t.key, label: t.label, applies_to: t.applies_to }, emp) || (t.applies_to === 'armed' && record !== null)
    if (!applies) continue
    listedTypeIds.add(t.id)

    const expiryDate = t.requires_expiry
      ? (record?.expiry_date ?? (t.key === SECURITY_LICENSE_DOC_KEY ? (facts.licenseExpiry ?? null) : null))
      : null
    const hasRecord = record !== null || (t.requires_expiry && t.key === SECURITY_LICENSE_DOC_KEY && expiryDate !== null)
    // A renewal submitted for a paper with no record yet leaves a placeholder (no date): a claim HR has not reviewed, not a held document.
    const stub = t.requires_expiry && !!record?.pending_renewal_id && expiryDate === null
    const s = stub ? { status: 'not_on_file' as const, daysLeft: null, text: 'Renewal awaiting review' }
      : hasRecord ? checklistStatus(expiryDate, today) : { status: 'not_on_file' as const, daysLeft: null, text: 'Not on file' }
    const oldScan = record !== null && isOldScan(record, t.key === SECURITY_LICENSE_DOC_KEY, facts.licenseGeneration)
    const row: ChecklistRow = { type: t, record, hasFile: !!record?.file_path, oldScan, status: s.status, expiryDate, daysLeft: s.daysLeft, statusText: s.text }
    ;(t.requires_expiry ? expiring : nonExpiring).push(row)
  }

  const other = records
    .filter((r) => !listedTypeIds.has(r.document_type_id))
    .map((record) => ({ record, typeLabel: types.find((t) => t.id === record.document_type_id)?.label ?? 'Other document' }))
    .sort((a, b) => a.typeLabel.localeCompare(b.typeLabel))

  const all = [...expiring, ...nonExpiring]
  const monthPrefix = today.slice(0, 7)
  const counts: ChecklistCounts = {
    onFile: all.filter((r) => r.status !== 'not_on_file').length,
    total: all.length,
    expired: all.filter((r) => r.status === 'expired').length,
    dueThisMonth: all.filter((r) => r.expiryDate !== null && r.status !== 'expired' && r.expiryDate.startsWith(monthPrefix)).length,
  }
  return { expiring, nonExpiring, other, counts }
}
