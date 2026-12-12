// Synthetic LicenceRow builders shared by the licence export tests (no real people).
import type { LicenceRow } from '@/lib/doc201/licence-list'

export const TODAY = '2026-11-14'
export const DET_A = '11111111-1111-4111-8111-111111111111'
export const DET_B = '22222222-2222-4222-8222-222222222222'

export function licenceRow(n: number, over: Partial<LicenceRow> = {}): LicenceRow {
  const hex = n.toString(16).padStart(12, '0')
  return {
    employeeId: `00000000-0000-4000-8000-${hex}`,
    fullName: `Guard, Test ${n}`,
    guardCode: `G${n}`,
    status: 'on_duty',
    detachmentId: DET_A,
    detachmentName: 'Alpha Site',
    commanderName: null,
    licenceExpiryDate: '2026-11-01',
    renewalInReview: false,
    submissionMarkerMissing: false,
    hardCopyState: null,
    lastNoticeAt: null,
    ...over,
  }
}

/** A row of the "No licence date" list: no expiry, no notice ever. */
export function noDateRow(n: number, over: Partial<LicenceRow> = {}): LicenceRow {
  return licenceRow(n, { licenceExpiryDate: null, lastNoticeAt: null, ...over })
}
