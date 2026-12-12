'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import { summarizeDdoCounts } from '@/lib/ddo/dashboard'

export type DdoComplianceCardData = {
  current: number
  due: number
  overdue: number
  total: number
  severity: 'ok' | 'warn' | 'danger'
  asOfMs: number
}

export async function getDdoComplianceData(): Promise<DdoComplianceCardData> {
  await requireAdmin()
  const supabase = await createClient()
  const { rows } = await loadDdoDashboard(supabase)
  const c = summarizeDdoCounts(rows)
  const severity = c.overdue > 0 ? 'danger' : c.due > 0 ? 'warn' : 'ok'
  return { ...c, severity, asOfMs: Date.now() }
}
