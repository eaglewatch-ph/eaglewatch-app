// A complete TravelRow with every optional field empty, for the Travel / Address fix list tests (override what the case reads).
import type { TravelRow } from '@/lib/accessibility/travel-loader'

export const travelRow = (over: Partial<TravelRow>): TravelRow => ({
  id: 'e0', guardName: 'Z', guardCode: 'G-0', detachmentId: 'd9', detachmentName: 'Alpha', city: null, guardAddress: null, detachmentAddress: null,
  routePreviewUrl: null, claimRaw: null, claimedMinutes: null, claimedGrade: null, km: null, computedMinutes: null, computedGrade: null, computedSource: null,
  grade: null, gradeSource: 'none', effectiveMinutes: null, verification: 'unverifiable', verificationDetail: '', homePrecision: null, hasHomeCoords: false,
  hasDetachmentCoords: false, street: null, barangay: null, geocodedAt: null, addressFixCategory: null, addressFixDismissedAt: null, addressFixNote: null,
  addressFingerprint: '', adminGrade: null, adminAt: null, overrideCurrent: false, transportModes: [], transportRaw: null, status: 'ungraded',
  accountIds: [], empStatus: null, startDate: null, lastConfirmedAt: null, ...over,
} as unknown as TravelRow)
