import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// #624: the page reads the whole payroll calendar oldest first, and PostgREST stops a plain select at 1,000 rows, so once a third
// year is loaded the newest cut-offs would silently be missing. The fake db caps any un-ranged read at 1,000 rows, like PostgREST.

const mocks = vi.hoisted(() => ({
  periods: [] as { id: string }[],
  failPeriods: false,
  orders: [] as string[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const rows = table === 'payroll_periods' ? mocks.periods : []
      const fail = table === 'payroll_periods' && mocks.failPeriods
      const reply = (data: unknown) => (fail ? { data: null, error: { message: 'boom', code: 'XX000' }, status: 500 } : { data, error: null, status: 200 })
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.order = (col: string) => { if (table === 'payroll_periods') mocks.orders.push(col); return q }
      q.range = async (from: number, to: number) => reply(rows.slice(from, Math.min(to + 1, from + 1000)))
      q.maybeSingle = async () => ({ data: null, error: null })
      q.then = (res: (v: unknown) => unknown) => res(reply(rows.slice(0, 1000)))
      return q
    },
  })),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({ isAdmin: true })), canEditSection: () => true }))
vi.mock('../PayrollPeriodsTable', () => ({ default: () => null }))

import PayrollPeriodsPage from '../page'

const tableRows = async () => {
  const shell = (await PayrollPeriodsPage()) as ReactElement<{ children: ReactElement<{ initialData: { id: string }[] }> }>
  return shell.props.children.props.initialData
}

beforeEach(() => {
  mocks.periods = []
  mocks.failPeriods = false
  mocks.orders = []
})

describe('Payroll periods page reads the whole calendar', () => {
  it('still lists the newest cut-offs once three years (1,080 periods) are loaded', async () => {
    mocks.periods = Array.from({ length: 1080 }, (_, i) => ({ id: `p${i}` }))
    const rows = await tableRows()
    expect(rows).toHaveLength(1080)
    expect(rows.at(-1)?.id).toBe('p1079')
    // Many batches share a start date: without the unique last key, pages could repeat some periods and skip others.
    expect(mocks.orders.slice(0, 2)).toEqual(['start_date', 'id'])
  })

  it('a failed read fails the page instead of showing an empty calendar', async () => {
    mocks.failPeriods = true
    await expect(PayrollPeriodsPage()).rejects.toThrow()
  })
})
