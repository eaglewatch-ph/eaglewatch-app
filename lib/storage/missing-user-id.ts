// Fail-closed guard for the upload stack: a user id that was PASSED but is empty or whitespace must never switch the
// account check off (`if (expectedUserId)`) or write to `<folder>//...`. Callers that never pass an id (`undefined`,
// e.g. the client-logos upload) are unaffected. See issue #1940.

import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery } from '@/lib/monitoring/report-upload-recovery'

export const MISSING_USER_ID_MESSAGE = 'Could not confirm your sign-in. Please sign in again and retry.'

/** True when an id was passed (not `undefined`) but is empty / whitespace. */
export function isBlankUserId(id: string | undefined | null): boolean {
  return id !== undefined && (id === null || id.trim() === '')
}

/** Record a refused upload: constant breadcrumb (hard rule h14) + the once-per-page-load Sentry tag. Sends nothing. */
export function noteMissingUserId(breadcrumb: string): void {
  addBreadcrumbLazy('upload.token', breadcrumb)
  reportUploadRecovery('missing_user_id')
}
