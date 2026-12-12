'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import type { CardData } from '@/lib/dashboard/types'
import { summarizeAwolCases, countRepeatOffenders } from '@/lib/awol/summary-pure'
import { countPriorRealAwol } from '@/lib/awol/repeat-awol'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type AwolCardData = {
  card: CardData
  breakdown: {
    confirmed: number
    bySequence: [number, number, number, number]
    onHold: number
    needsAttention: number
    awaitingConfirmation: number
    permanentThisMonth: number
    repeatOffenders: number
  }
}

export async function getAwolSummaryData(): Promise<AwolCardData> {
  await requireAdmin()
  const supabase = await createClient()

  const monthStartIso = `${getRequestTodayPHT().slice(0, 7)}-01T00:00:00+08:00`

  const [openRes, permRes] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('awol_cases')
      .select('id, employee_id, hold_state, confirmed_at, current_notice_sequence, employees(full_name)')
      .is('closed_at', null)
      .order('created_at', { ascending: true }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('awol_cases')
      .select('id', { count: 'exact', head: true })
      .eq('outcome', 'permanent')
      .gte('closed_at', monthStartIso),
  ])

  if (openRes.error) throw new Error(`AWOL summary failed: ${openRes.error.message}`)
  if (permRes.error) console.error('[awol-summary] permanent-this-month count failed', { error: permRes.error })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cases = (openRes.data ?? []) as any[]
  const sum = summarizeAwolCases(cases)
  const heroNum = sum.total

  // Compute repeat-offenders count: how many open cases belong to a guard
  // who has >=1 prior real (closed returned/permanent) AWOL case.
  const openEmpIds = Array.from(new Set(cases.map((c: any) => c.employee_id).filter(Boolean)))
  let repeatOffenders = 0
  if (openEmpIds.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: closed } = await (supabase as any).from('awol_cases')
      .select('id, employee_id, outcome, closed_at')
      .in('employee_id', openEmpIds)
      .not('closed_at', 'is', null)
    const byGuard = new Map<string, { id: string; outcome: string | null; closed_at: string | null }[]>()
    for (const r of (closed ?? []) as any[]) {
      const arr = byGuard.get(r.employee_id) ?? []
      arr.push(r); byGuard.set(r.employee_id, arr)
    }
    const repeatGuardIds = new Set<string>()
    for (const [gid, rows] of byGuard) if (countPriorRealAwol(rows) >= 1) repeatGuardIds.add(gid)
    repeatOffenders = countRepeatOffenders(cases as any, repeatGuardIds)
  }
  const severity: CardData['severity'] = heroNum >= 5 ? 'danger' : heroNum >= 2 ? 'warn' : 'ok'

  const card: CardData = {
    heroNum,
    severity,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    items: cases.slice(0, 3).map((c: any) => ({
      id: c.id,
      name: c.employees?.full_name ?? '—',
      subText:
        c.hold_state === 'needs_attention' ? 'Needs attention'
        : c.hold_state === 'dmc_hold' || c.hold_state === 'no_attendance' ? 'On hold (DMC)'
        : !c.confirmed_at ? 'Awaiting confirmation'
        : c.current_notice_sequence > 0 ? `Notice ${c.current_notice_sequence} sent`
        : 'Confirmed',
      rightLabel: c.hold_state === 'needs_attention' ? '⚑' : undefined,
      href: '/dashboard/admin/deployment/awol-notices/active',
    })),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/deployment/awol-notices',
    emptyMessage: 'No open AWOL cases.',
  }

  return {
    card,
    breakdown: {
      confirmed: sum.confirmed,
      bySequence: sum.bySequence,
      onHold: sum.onHold,
      needsAttention: sum.needsAttention,
      awaitingConfirmation: sum.awaitingConfirmation,
      permanentThisMonth: permRes.count ?? 0,
      repeatOffenders,
    },
  }
}
