// Thin 'use server' wrapper around getCrossDetachmentAllowance so the
// client component (AllowanceAcrossDetachmentsClient) can fetch via
// useEffect. Pattern mirrors lib/guard-requests/decision-support-actions.ts.

'use server'

import { requireAdmin } from '@/lib/auth'
import {
  getCrossDetachmentAllowance,
  type CrossDetachmentAllowanceResult,
} from './cross-detachment'

export async function fetchCrossDetachmentAllowance(
  employeeId: string,
): Promise<CrossDetachmentAllowanceResult> {
  await requireAdmin()
  return getCrossDetachmentAllowance(employeeId)
}
