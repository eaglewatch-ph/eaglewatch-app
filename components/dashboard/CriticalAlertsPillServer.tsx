// components/dashboard/CriticalAlertsPillServer.tsx
// Async RSC wrapper so CriticalAlertsPill can be Suspense-streamed without
// blocking TTFB. AdminDashboard wraps this in <Suspense> + preserves the
// Tier-1 visual slot — only the data source becomes streaming.

import {
  getCriticalAlertsSummary,
  type CriticalAlertsSummary,
} from '@/lib/dashboard/actions/critical-alerts'
import { CriticalAlertsPill } from './CriticalAlertsPill'

const ALL_CLEAR_FALLBACK: CriticalAlertsSummary = {
  signals: [
    { key: 'stale-incidents', label: 'Stale critical incidents', count: 0, href: '/dashboard/reports/securityassistant/critical-incident', hint: '' },
    { key: 'cron-failures',   label: 'Cron failures',            count: 0, href: '/dashboard/admin/cron-health?status=failed',            hint: '' },
    { key: 'blocked-actions', label: 'Blocked actions',          count: 0, href: '/dashboard/admin/audit-log?q=%25blocked',              hint: '' },
  ],
  totalCount: 0,
  state: 'green',
}

export async function CriticalAlertsPillServer() {
  const summary = await getCriticalAlertsSummary().catch((err) => {
    console.error('[dashboard] getCriticalAlertsSummary failed:', err)
    // Degrade to all-clear; pill renders the empty-state copy.
    return ALL_CLEAR_FALLBACK
  })
  return <CriticalAlertsPill summary={summary} />
}
