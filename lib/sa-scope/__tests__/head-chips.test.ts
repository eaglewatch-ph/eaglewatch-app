import { describe, it, expect, vi, afterEach } from 'vitest'
import { deriveSaChipEmployees, loadHeadChipInfo } from '../head-chips'
import { isHeadGrantEffective } from '../head-grant'

afterEach(() => vi.restoreAllMocks())

// from(t).select(cols).in(col, vals) → thenable result
function client(result: { data: unknown; error: unknown } | (() => never)) {
  const calls: Array<{ table: string; select: string; col: string; vals: string[] }> = []
  return {
    calls,
    from: (table: string) => ({
      select: (select: string) => ({
        in: (col: string, vals: string[]) => {
          calls.push({ table, select, col, vals })
          if (typeof result === 'function') return result()
          return Promise.resolve(result)
        },
      }),
    }),
  }
}

describe('isHeadGrantEffective', () => {
  it('needs employee_type sa and a not-permanently-out status', () => {
    expect(isHeadGrantEffective('sa', 'on_duty')).toBe(true)
    expect(isHeadGrantEffective('sa', null)).toBe(true)
    expect(isHeadGrantEffective('guard', 'on_duty')).toBe(false)
    expect(isHeadGrantEffective(null, 'on_duty')).toBe(false)
    for (const s of ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) {
      expect(isHeadGrantEffective('sa', s)).toBe(false)
    }
  })
})

describe('loadHeadChipInfo', () => {
  it('skips the query entirely when there is no employee', async () => {
    const c = client({ data: [], error: null })
    expect(await loadHeadChipInfo(c, [])).toEqual({})
    expect(c.calls).toHaveLength(0)
  })

  it('reads sa_client_heads for the given ids and groups client names per employee', async () => {
    const c = client({
      data: [
        { employee_id: 'e1', clients: { name: 'Planet Sports' } },
        { employee_id: 'e1', clients: [{ name: 'McDonalds' }] },
        { employee_id: 'e2', clients: { name: 'Acme' } },
      ],
      error: null,
    })
    const out = await loadHeadChipInfo(c, [
      { id: 'e1', employeeType: 'sa', status: 'on_duty' },
      { id: 'e2', employeeType: 'guard', status: 'on_duty' },
      { id: 'e3', employeeType: 'sa', status: 'on_duty' },
    ])
    expect(c.calls).toEqual([
      { table: 'sa_client_heads', select: 'employee_id, clients(name)', col: 'employee_id', vals: ['e1', 'e2', 'e3'] },
    ])
    expect(out.e1).toEqual({ clientNames: ['McDonalds', 'Planet Sports'], inactive: false })
    expect(out.e2).toEqual({ clientNames: ['Acme'], inactive: true })
    expect(out.e3).toBeUndefined()
  })

  it('marks a grant on a permanently-out SA inactive', async () => {
    const c = client({ data: [{ employee_id: 'e1', clients: { name: 'Acme' } }], error: null })
    const out = await loadHeadChipInfo(c, [{ id: 'e1', employeeType: 'sa', status: 'resigned' }])
    expect(out.e1.inactive).toBe(true)
  })

  it('shows no chips and warns when the read returns an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = client({ data: null, error: { message: 'boom' } })
    expect(await loadHeadChipInfo(c, [{ id: 'e1', employeeType: 'sa', status: null }])).toEqual({})
    expect(warn.mock.calls[0][0]).toContain('[head-sa]')
  })

  it('never throws: a thrown read also yields no chips', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = client(() => { throw new Error('network') })
    expect(await loadHeadChipInfo(c, [{ id: 'e1', employeeType: 'sa', status: null }])).toEqual({})
    expect(warn).toHaveBeenCalled()
  })
})

describe('deriveSaChipEmployees (Supervisors-tab SA rows)', () => {
  const rows = [
    { employee_id: 'e-sa', position: 'Security Assistant' },
    { employee_id: 'e-typed', position: 'Supervisor' },
    { employee_id: 'e-guard-titled', position: 'Security Assistant' },
    { employee_id: 'e-other', position: 'Supervisor' },
  ]
  const typeById = new Map<string, string | null>([['e-sa', 'sa'], ['e-typed', 'sa'], ['e-other', 'supervisor']])
  const statusById = new Map([['e-sa', { status: 'on_duty' }], ['e-typed', { status: 'resigned' }]])

  it('keeps SA-position or sa-typed rows only', () => {
    expect(deriveSaChipEmployees(rows, typeById, statusById).map((e) => e.id))
      .toEqual(['e-sa', 'e-typed', 'e-guard-titled'])
  })

  it('carries employee_type and status through', () => {
    const [sa, typed] = deriveSaChipEmployees(rows, typeById, statusById)
    expect(sa).toEqual({ id: 'e-sa', employeeType: 'sa', status: 'on_duty' })
    expect(typed).toEqual({ id: 'e-typed', employeeType: 'sa', status: 'resigned' })
  })

  it('an unknown employee_type is null, not assumed sa (so its chip reads inactive)', () => {
    const guardTitled = deriveSaChipEmployees(rows, typeById, statusById).find((e) => e.id === 'e-guard-titled')!
    expect(guardTitled).toEqual({ id: 'e-guard-titled', employeeType: null, status: null })
    expect(isHeadGrantEffective(guardTitled.employeeType, guardTitled.status)).toBe(false)
  })
})
