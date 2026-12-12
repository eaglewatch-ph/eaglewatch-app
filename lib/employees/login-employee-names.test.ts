import { describe, expect, it } from 'vitest'
import { buildLoginEmployeeNames, employeeNamesByLogin } from './login-employee-names'

const emp = (full_name: string, user_id: string | null, linked_user_ids: string[] = []) => ({ full_name, user_id, linked_user_ids })

describe('buildLoginEmployeeNames', () => {
  it('names a linked (alias) login after its employee', () => {
    expect(buildLoginEmployeeNames([], [emp('Santos, Sally', null, ['u-alias'])]).get('u-alias')).toBe('Santos, Sally')
  })
  it("a login's own employee row beats another row that merely lists it as an alias, whatever the read order", () => {
    const names = buildLoginEmployeeNames(
      [emp('Reyes, Ana', 'u-ad', ['u-sa']), emp('Santos, Sally', 'u-sa')],
      [emp('Reyes, Ana', 'u-ad', ['u-sa'])],
    )
    expect(names.get('u-sa')).toBe('Santos, Sally')
    expect(names.get('u-ad')).toBe('Reyes, Ana')
  })
  it('skips rows without a name', () => {
    expect(buildLoginEmployeeNames([emp('', 'u1')], []).size).toBe(0)
  })
})

describe('employeeNamesByLogin', () => {
  const fake = (rows: ReturnType<typeof emp>[], fail = false) => ({
    from: () => {
      let filter: (r: ReturnType<typeof emp>) => boolean = () => true
      const q: Record<string, unknown> = {
        select: () => q, order: () => q,
        in: (_c: string, ids: string[]) => { filter = (r) => !!r.user_id && ids.includes(r.user_id); return q },
        overlaps: (_c: string, ids: string[]) => { filter = (r) => r.linked_user_ids.some((x) => ids.includes(x)); return q },
        range: async (from: number, to: number) =>
          fail ? { data: null, error: { message: 'boom' }, status: 500 } : { data: rows.filter(filter).slice(from, to + 1), error: null, status: 200 },
      }
      return q
    },
  })
  it('resolves by user_id and by linked_user_ids', async () => {
    const names = await employeeNamesByLogin(fake([emp('Santos, Sally', null, ['u-alias']), emp('Reyes, Ana', 'u-ad')]), ['u-alias', 'u-ad'])
    expect([...names]).toEqual(expect.arrayContaining([['u-alias', 'Santos, Sally'], ['u-ad', 'Reyes, Ana']]))
  })
  it('returns an empty map for no ids without querying', async () => {
    expect((await employeeNamesByLogin({ from: () => { throw new Error('should not query') } }, [])).size).toBe(0)
  })
  it('throws on a failed chunk instead of dropping names', async () => {
    await expect(employeeNamesByLogin(fake([], true), ['u1'])).rejects.toThrow(/boom/)
  })
})
