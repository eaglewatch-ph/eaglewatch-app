// app/dashboard/admin/human-resources/experience/backfill/export/route.ts
import { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { escapeCsvCell as csvCell } from '@/lib/csv'
import { exitReasonLabel } from '@/lib/experience/constants'
import { loadBackfillWorklist, type BackfillKind } from '../data'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const { rows, today } = await loadBackfillWorklist(admin)

  const sp = req.nextUrl.searchParams
  // Mirrors the client's kind switcher — without it the CSV would mix both
  // lists, whose columns mean different things.
  const kind: BackfillKind = sp.get('kind') === 'undated_exit' ? 'undated_exit' : 'prior_stint'
  const tab = sp.get('tab') ?? 'pending'
  const q = (sp.get('q') ?? '').trim().toLowerCase()

  const filtered = rows.filter(r => r.kind === kind && r.tab === tab && (
    !q
    || r.name.toLowerCase().includes(q)
    || (r.currentCode ?? '').toLowerCase().includes(q)
    || (r.priorCode ?? '').toLowerCase().includes(q)
    || (r.detachment ?? '').toLowerCase().includes(q)
  ))

  const isExit = kind === 'undated_exit'
  const header = isExit
    ? ['Name', 'Guard code', 'Exit date', 'Exit date known', 'Exit reason', 'Detachment', 'Status', 'Stint start', 'Years', 'Skip note']
    : ['Name', 'Current code', 'Prior code', 'Current stint start', 'Detachment', 'Status', 'Prior start', 'Prior end', 'Years', 'Skip note']
  const lines = [header.join(',')]
  for (const r of filtered) {
    const years = csvCell(r.years != null ? r.years.toFixed(2) : null)
    lines.push((isExit
      ? [
          csvCell(r.name), csvCell(r.currentCode), csvCell(r.exitDate),
          csvCell(r.exitDateIsPlaceholder ? 'No' : 'Yes'),
          csvCell(r.exitReason ? exitReasonLabel(r.exitReason) : null),
          csvCell(r.detachment), csvCell(r.status), csvCell(r.start), years, csvCell(r.skipNote),
        ]
      : [
          csvCell(r.name), csvCell(r.currentCode), csvCell(r.priorCode), csvCell(r.currentStintStart),
          csvCell(r.detachment), csvCell(r.status), csvCell(r.start), csvCell(r.end), years, csvCell(r.skipNote),
        ]
    ).join(','))
  }

  const slug = isExit ? 'undated-exit-backfill' : 'prior-stint-backfill'
  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${slug}-${tab}-${today}.csv"`,
    },
  })
}
