const DISCIPLINE_CASES = '/dashboard/admin/discipline-cases'

/** Deep-link that auto-opens a specific IAS-backed case's drawer on the workbench. */
export function disciplineCaseHref(iasRecordId: string): string {
  return `${DISCIPLINE_CASES}?case=${encodeURIComponent(iasRecordId)}`
}

/** Deep-link to the workbench filtered to a detachment. */
export function disciplineDetachmentHref(detachmentId: string): string {
  return `${DISCIPLINE_CASES}?det=${encodeURIComponent(detachmentId)}`
}

/** Deep-link to the Manpower-Deviation tab filtered to a source. */
export function disciplineSourceHref(source: string): string {
  return `${DISCIPLINE_CASES}?tab=deviation&source=${encodeURIComponent(source)}`
}

/** Deep-link to the workbench filtered to a specific filer (profiles.id / auth.users.id UUID). */
export function disciplineFiledByHref(userId: string): string {
  return `${DISCIPLINE_CASES}?sup=${encodeURIComponent(userId)}`
}

const BIOMETRICS_BASE = '/dashboard/admin/manhour/biometrics'

/**
 * Deep-link to a specific violation row on the biometrics audit page.
 * If batchId is falsy (violation has no known import batch), falls back to the
 * batch index page — the violation cannot be located without a batch context.
 */
export function biometricViolationHref(batchId: string | null, violationId: string): string {
  if (!batchId) return BIOMETRICS_BASE
  return `${BIOMETRICS_BASE}/${batchId}?violation=${encodeURIComponent(violationId)}`
}
