'use server'

import { requireAdmin } from '@/lib/auth'
import { getAllowanceHistory } from './history-reader'
import type { HistoryPoint } from './history'

export async function fetchAllowanceHistory(
  detachmentId: string,
  employeeId: string,
): Promise<HistoryPoint[]> {
  await requireAdmin()
  return getAllowanceHistory(detachmentId, employeeId, 12)
}
