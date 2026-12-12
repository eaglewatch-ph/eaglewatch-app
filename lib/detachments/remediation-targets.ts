// Where each tracked "missing field" is fixed on the detachment page.
// Form fields live on a DetachmentForm tab and are focused by their input `name`
// (which equals the RemediationFieldKey for every form field); `link-out`
// fields (map coordinates, IDOF) have their own page and use `hrefFor`.
import { missingFieldsFor, type RemediationFieldKey, type RemediationRow } from './remediation'

export type DetachmentFormTab =
  | 'basic' | 'manhours' | 'dar' | 'supervisors' | 'requirements' | 'deployment' | 'dmc-billing'

// Record<RemediationFieldKey, …> makes adding a field to REMEDIATION_FIELDS a
// compile error until it is placed here.
export const REMEDIATION_FIELD_TAB: Record<RemediationFieldKey, DetachmentFormTab | null> = {
  client_email_recipients: 'basic',
  contact_number: 'basic',
  email: 'basic',
  primary_contact: 'basic',
  start_date: 'basic',
  address_1: 'basic',
  end_date: 'basic',
  dtr_filing_start_date: 'dar',
  coordinates: null,
  idof: null,
}

export type MissingFieldItem =
  | { key: RemediationFieldKey; label: string; kind: 'form'; tab: DetachmentFormTab; field: string }
  | { key: RemediationFieldKey; label: string; kind: 'link'; href: string }

/** Plain, serialisable list for the "N% complete" popover. Only fields that count toward the % are listed. */
export function missingFieldItems(row: RemediationRow): MissingFieldItem[] {
  return missingFieldsFor(row)
    .filter((f) => f.countsTowardCompleteness !== false)
    .map((f): MissingFieldItem => {
      const tab = REMEDIATION_FIELD_TAB[f.key]
      if (tab) return { key: f.key, label: f.label, kind: 'form', tab, field: f.key }
      return {
        key: f.key, label: f.label, kind: 'link',
        href: f.hrefFor?.(row) ?? `/dashboard/admin/clients/detachments/${row.id}`,
      }
    })
}
