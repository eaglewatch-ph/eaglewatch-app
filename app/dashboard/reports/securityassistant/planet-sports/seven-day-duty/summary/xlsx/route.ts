import { sevenDaySummaryXlsx } from '../../../../_shared/seven-day-summary-xlsx'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
// Per viewer and personal data: never cached.
export const dynamic = 'force-dynamic'

// authz-ok: delegates to sevenDaySummaryXlsx in ../../../../_shared/seven-day-summary-xlsx.ts, which calls requireSevenDaySummaryViewer (seven-day-summary-gate.ts)
export async function GET(req: Request) {
  return sevenDaySummaryXlsx('planet-sports', req)
}
