import { describe, it, expect, vi } from 'vitest'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'

function client(result: { data: unknown; error: unknown }) {
  const or = vi.fn(async () => result)
  const select = vi.fn(() => ({ or }))
  const from = vi.fn(() => ({ select }))
  return { from, select, or }
}

describe('loadOwnEmployeeIds', () => {
  it('returns every matching record (primary and alias) and matches on both columns', async () => {
    const c = client({ data: [{ id: 'emp-1' }, { id: 'emp-9' }], error: null })
    const r = await loadOwnEmployeeIds(c, 'user-1')
    expect(r).toEqual({ ok: true, ids: new Set(['emp-1', 'emp-9']) })
    expect(c.from).toHaveBeenCalledWith('employees')
    expect(c.or).toHaveBeenCalledWith('user_id.eq.user-1,linked_user_ids.cs.{user-1}')
  })
  it('an account with no employee record is ok with an empty set', async () => {
    expect(await loadOwnEmployeeIds(client({ data: [], error: null }), 'u')).toEqual({ ok: true, ids: new Set() })
  })
  it('fails closed on a query error', async () => {
    expect(await loadOwnEmployeeIds(client({ data: null, error: { message: 'boom' } }), 'u')).toEqual({ ok: false })
  })
})
