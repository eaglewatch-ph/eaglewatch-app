import { describe, it, expect } from 'vitest'
import { sevenDayDecisionsWaitingRule as rule } from '../seven-day-decisions-waiting'
import { ANOMALY_RULES } from '../../registry'
import { ADMIN_CLASSIFICATIONS } from '@/lib/admin-rbac/sections'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { isAnomalyRuleVisible } from '../../visibility'

const DRILL = '/dashboard/reports/securityassistant/seven-day-approvals'

type Filing = { created_at: string } | null
type Link = { id: number; superseded_at: string | null; superseded_reason: string | null; decision_id: string | null; submission: Filing }
type Day = { id: string; status: string; client_kind: string; guard_id: string; streak_start: string; seven_day_submissions: Filing; seven_day_duty_links: Link[] }
const link = (id: number, at: string | null, supersededAs: string | null = null): Link => ({
  id, superseded_at: supersededAs && '2026-10-13T00:00:00Z', superseded_reason: supersededAs, decision_id: null, submission: at === null ? null : { created_at: at },
})
/** `at` = when the day's reason was filed; null = the filing cannot be read. */
const day = (id: string, at: string | null, over: Partial<Day> = {}): Day => ({
  id, status: 'for_approval', client_kind: 'mcdonalds', guard_id: 'g1', streak_start: '2026-10-01',
  seven_day_submissions: at === null ? null : { created_at: at }, seven_day_duty_links: [link(1, at)], ...over,
})

/** Serves the rows in id order, by offset (`range`) or after an id cursor (`or` + `limit`). `afterFirstPage` changes them between two requests. */
function ctxOf(rows: Day[], error: { message: string } | null = null, afterFirstPage?: () => void) {
  let requests = 0
  const from = () => {
    let status = ''
    let cursor = ''
    const serve = (start: number, size: number) => {
      const found = rows.filter((r) => (!status || r.status === status) && r.id > cursor).sort((a, b) => a.id.localeCompare(b.id)).slice(start, start + size)
      // Copies: a later change must not rewrite what was already sent.
      const data = error ? null : found.map((r) => ({ ...r }))
      if (++requests === 1) afterFirstPage?.()
      return Promise.resolve({ data, error, status: error ? 500 : 200 })
    }
    const q = {
      select: () => q,
      eq: (_column: string, value: string) => { status = value; return q },
      or: (expr: string) => { cursor = /^id\.gt\."(.+)"$/.exec(expr)![1]; return q },
      order: () => q,
      limit: (n: number) => serve(0, n),
      range: (start: number, end: number) => serve(start, end - start + 1),
    }
    return q
  }
  return { supabase: { from } as never, today: '2026-10-14' }
}

const access = (classifications: AdminAccess['classifications'] = ['operations'], restrictions: string[] = []): AdminAccess => ({
  isActive: true, userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications, managerClassifications: [], restrictions: new Set(restrictions),
})

describe('sevenDayDecisionsWaitingRule', () => {
  it('is registered', () => {
    expect(ANOMALY_RULES).toContain(rule)
  })

  it('does not count a case filed 2 days ago (by the PHT date), and counts one filed 3 days ago', async () => {
    // 17:00 UTC on the 11th is already the 12th in Manila.
    expect(await rule.compute(ctxOf([day('a', '2026-10-11T17:00:00Z')]))).toMatchObject({ count: 0, severity: 'ok', items: [] })

    const r = await rule.compute(ctxOf([day('a', '2026-10-11T01:00:00Z')]))
    expect(r).toMatchObject({ count: 1, severity: 'warn', drillHref: DRILL })
    expect(r.items).toEqual([{
      id: 'seven-day-decisions-waiting', href: DRILL, severity: 'warn',
      name: '1 7th-day case waiting more than 2 days for a decision',
      subText: 'Oldest: 3 days. Open 7th-Day Approvals and approve, return or reject.',
    }])
  })

  // The dashboard row renders only the label, the subtitle and the count: a tick or a number with no threshold misleads.
  it('names the threshold in the label, and the oldest wait under it only when a case is late', async () => {
    const label = '7th-day cases waiting over 2 days'
    expect(rule.label).toBe(label)
    const clear = await rule.compute(ctxOf([day('a', '2026-10-13T01:00:00Z')]))
    expect(clear).toMatchObject({ label, count: 0 })
    expect(clear.subtitle).toBeUndefined()
    expect(await rule.compute(ctxOf([day('a', '2026-10-11T01:00:00Z')]))).toMatchObject({ label, count: 1, subtitle: 'Oldest: 3 days' })
  })

  it('still counts an overdue case on the second page when a first-page day is decided between the two requests', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => day(`d${String(i).padStart(4, '0')}`, '2026-10-13T01:00:00Z', { guard_id: `g${i}` }))
    rows.push(day('d1000', '2026-10-09T01:00:00Z', { guard_id: 'late' }))
    expect(await rule.compute(ctxOf(rows, null, () => { rows[0].status = 'approved' }))).toMatchObject({ count: 1, severity: 'warn' })
  })

  it('counts one streak once, dated by its earliest filing', async () => {
    const r = await rule.compute(ctxOf([day('a', '2026-10-13T01:00:00Z'), day('b', '2026-10-09T01:00:00Z'), day('c', '2026-10-12T01:00:00Z')]))
    expect(r.count).toBe(1)
    expect(r.items[0].subText).toContain('Oldest: 5 days.')
  })

  it('counts a changed reason from its first filing, and is unavailable when that filing cannot be read', async () => {
    const changed = (first: string | null) => day('a', '2026-10-13T01:00:00Z', { seven_day_duty_links: [link(1, first, 'resubmitted'), link(2, '2026-10-13T01:00:00Z')] })
    expect(await rule.compute(ctxOf([changed('2026-10-09T01:00:00Z')]))).toMatchObject({ count: 1, subtitle: 'Oldest: 5 days' })
    expect(await rule.compute(ctxOf([changed(null)]))).toMatchObject({ unavailable: true, count: 0 })
  })

  it('counts the same guard at both clients, and a second streak, as cases of their own; a decided day is not waiting', async () => {
    const at = '2026-10-10T01:00:00Z'
    const r = await rule.compute(ctxOf([
      day('a', at), day('b', at, { client_kind: 'planet-sports' }), day('c', at, { streak_start: '2026-09-01' }),
      day('d', at, { guard_id: 'g2', status: 'approved' }),
    ]))
    expect(r.count).toBe(3)
    expect(r.items[0].name).toBe('3 7th-day cases waiting more than 2 days for a decision')
  })

  it('reports unavailable (never "clear") when the read fails or a filing cannot be read', async () => {
    expect(await rule.compute(ctxOf([], { message: 'permission denied' }))).toMatchObject({ unavailable: true, count: 0 })
    expect(await rule.compute(ctxOf([day('a', '2026-10-09T01:00:00Z'), day('b', null, { guard_id: 'g2' })]))).toMatchObject({ unavailable: true, count: 0 })
  })

  it('shows the card to a decider of any classification', () => {
    for (const c of ADMIN_CLASSIFICATIONS) expect(isAnomalyRuleVisible(rule, access([c])), c).toBe(true)
  })

  it('hides the card from an admin who cannot decide, and from a viewer with no admin access', () => {
    expect(isAnomalyRuleVisible(rule, access(['operations'], ['operations:reports-sa:write']))).toBe(false)
    expect(isAnomalyRuleVisible(rule, access(['operations'], ['operations:reports-sa:read']))).toBe(false)
    expect(isAnomalyRuleVisible(rule, null)).toBe(false)
  })
})
