// lib/dashboard/actions/beyond-12-awaiting-ack.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { holdsDept } from '@/lib/beyond-12/read'
import type { CardData } from '@/lib/dashboard/types'
import type { Beyond12Dept } from '@/types/reports'

// "Beyond 12 awaiting acknowledgement": supervisor-filed reports at stage 'final' whose acknowledgement for the VIEWER's department is
// still empty (deployment_ack_at for Post Deployment, manhour_ack_at for Manhour; a Super Admin / Department Manager holds both).
// Same predicate as the Beyond 12 list's `awaiting` filter (lib/beyond-12/read.ts), so the count matches the page the card opens.

const LIST_PATH = '/dashboard/reports/beyond-12-hours'
const DEPT_LABEL: Record<Beyond12Dept, string> = { deployment: 'Post Deployment', manhour: 'Manhour' }
const ACK_COLUMN: Record<Beyond12Dept, string> = { deployment: 'deployment_ack_at', manhour: 'manhour_ack_at' }

export async function getBeyond12AwaitingAckData(): Promise<CardData> {
  await requireAdmin()
  const access = await getAdminAccess()
  const depts = (['deployment', 'manhour'] as const).filter((d) => !!access && holdsDept(access, d))
  if (depts.length === 0) throw new Error('Forbidden')
  const supabase = await createClient()

  const base = () =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('beyond_12_hours').select('id', { count: 'exact', head: true }).eq('filed_via', 'supervisor').eq('stage', 'final')
  const perDept = await Promise.all(depts.map(async (d) => ({ dept: d, res: await base().is(ACK_COLUMN[d], null) })))
  // A viewer holding both departments sees each count, and the number of reports waiting on EITHER (never one report counted twice).
  const either = depts.length > 1 ? await base().or(`${ACK_COLUMN.deployment}.is.null,${ACK_COLUMN.manhour}.is.null`) : null
  for (const r of [...perDept.map((p) => p.res), ...(either ? [either] : [])]) {
    if (r.error) throw new Error('Beyond 12 awaiting acknowledgement: fetch failed')
  }

  const total = either ? (either.count ?? 0) : (perDept[0].res.count ?? 0)
  const severity: CardData['severity'] = total >= 10 ? 'danger' : total >= 3 ? 'warn' : 'ok'
  return {
    heroNum: total,
    severity,
    items: perDept.map(({ dept, res }) => ({
      id: dept,
      name: DEPT_LABEL[dept],
      subText: 'Final reports not yet acknowledged',
      rightLabel: String(res.count ?? 0),
      rightSeverity: (res.count ?? 0) > 0 ? 'warn' : 'ok',
      href: `${LIST_PATH}?awaiting=${dept}`,
    })),
    asOfMs: Date.now(),
    // One department: its own filter. Both: the either-department filter, so the list holds exactly the reports the hero number counts.
    viewAllHref: `${LIST_PATH}?awaiting=${depts.length > 1 ? 'any' : depts[0]}`,
    emptyMessage: 'Nothing is waiting for your acknowledgement.',
  }
}
