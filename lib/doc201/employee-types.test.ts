import { describe, expect, it, vi } from 'vitest'
import { loadEmployeeTypes } from './employee-types'

// One paged read: select().in('employee_type', [...]).order('id').range(). The fake applies the type filter like PostgREST would.
const client = (data: { id: string; employee_type: string | null }[] | null, error: unknown = null) => {
  const inSpy = vi.fn()
  return {
    inSpy,
    from: vi.fn(() => ({
      select: () => ({
        in: (col: string, types: string[]) => {
          inSpy(col, types)
          return { order: () => ({ range: async () => ({ data: data?.filter((r) => types.includes(r.employee_type ?? '')) ?? null, error, status: error ? 400 : 200 }) }) }
        },
      }),
    })),
  }
}

describe('loadEmployeeTypes', () => {
  it('maps requested ids to their tagged employee_type in ONE read; guards (and unknown ids) are absent', async () => {
    const sb = client([
      { id: 'a', employee_type: 'supervisor' },
      { id: 'b', employee_type: 'guard' },
      { id: 'c', employee_type: 'office' },
      { id: 'other', employee_type: 'sa' },
    ])
    const m = await loadEmployeeTypes(sb, ['a', 'b', 'a', 'c', 'zz'])
    expect([...m]).toEqual([['a', 'supervisor'], ['c', 'office']])
    expect(sb.from).toHaveBeenCalledTimes(1)
    expect(sb.inSpy).toHaveBeenCalledWith('employee_type', ['supervisor', 'sa', 'office'])
  })
  it('reads nothing for an empty id list', async () => {
    const sb = client([])
    expect((await loadEmployeeTypes(sb, [])).size).toBe(0)
    expect(sb.from).not.toHaveBeenCalled()
  })
  it('a failed read yields an empty map (untagged names) and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const m = await loadEmployeeTypes(client(null, { code: 'XX000' }), ['a'])
    expect(m.size).toBe(0)
    expect(err).toHaveBeenCalledWith('[doc201] loadEmployeeTypes', expect.anything())
    err.mockRestore()
  })
})
