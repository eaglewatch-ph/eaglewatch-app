// getAccessibleDetachmentIds: OWN assignments only; `opts.position` narrows to one
// detachment_supervisors.position (the head-SA "My stores" view passes 'Security Assistant').
import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
import { getAccessibleDetachmentIds, getAccessibleDetachmentScope } from '@/lib/dtr-scope'

function fake(rows: Array<{ detachment_id: string; position: string }>) {
  const eqs: Array<[string, unknown]> = []
  const client = {
    eqs,
    from: (table: string) => {
      if (table === 'employees') {
        const emp: Record<string, unknown> = { or: () => emp, maybeSingle: async () => ({ data: { id: 'e1' }, error: null }) }
        return { select: () => emp }
      }
      let filtered = rows
      const q: Record<string, unknown> = {
        eq: (col: string, val: unknown) => {
          eqs.push([col, val])
          if (col === 'position') filtered = filtered.filter((r) => r.position === val)
          return q
        },
        then: (res: (v: unknown) => unknown) => res({ data: filtered, error: null }),
      }
      return { select: () => q }
    },
  }
  return client
}
const rows = [
  { detachment_id: 'd-sa', position: 'Security Assistant' },
  { detachment_id: 'd-sup', position: 'Supervisor' },
]

describe('getAccessibleDetachmentIds position option', () => {
  it('no option: every assignment (unchanged behaviour)', async () => {
    const c = fake(rows)
    expect(await getAccessibleDetachmentIds(c as never, 'u1', false)).toEqual(['d-sa', 'd-sup'])
    expect(c.eqs.some(([col]) => col === 'position')).toBe(false)
  })
  it("{ position: 'Security Assistant' }: only the SA-position assignments", async () => {
    const c = fake(rows)
    expect(await getAccessibleDetachmentIds(c as never, 'u1', false, { position: 'Security Assistant' })).toEqual(['d-sa'])
  })
  it('admin: null regardless', async () => {
    expect(await getAccessibleDetachmentIds(fake(rows) as never, 'u1', true, { position: 'Security Assistant' })).toBeNull()
  })
})

// #2672: a failed read must be reportable (the arrival replay keeps the item for retry), while getAccessibleDetachmentIds keeps
// answering [] for its ~35 other callers, and a successful empty read stays an ordinary "none".
function failing(opts: { empErr?: { code?: string }; rowsErr?: { code?: string }; emp?: { id: string } | null }) {
  return {
    from: (table: string) => {
      if (table === 'employees') {
        const emp: Record<string, unknown> = {
          or: () => emp,
          maybeSingle: async () => ({ data: opts.empErr ? null : (opts.emp === undefined ? { id: 'e1' } : opts.emp), error: opts.empErr ?? null }),
        }
        return { select: () => emp }
      }
      const q: Record<string, unknown> = { eq: () => q, then: (res: (v: unknown) => unknown) => res({ data: opts.rowsErr ? null : [], error: opts.rowsErr ?? null }) }
      return { select: () => q }
    },
  }
}
describe('getAccessibleDetachmentScope readFailed', () => {
  it('a failed employees read: readFailed, and the old helper still says []', async () => {
    const c = failing({ empErr: { code: '57014' } })
    expect(await getAccessibleDetachmentScope(c as never, 'u1', false)).toEqual({ ids: [], readFailed: true })
    expect(await getAccessibleDetachmentIds(c as never, 'u1', false)).toEqual([])
  })
  it('a failed assignments read: readFailed', async () => {
    expect(await getAccessibleDetachmentScope(failing({ rowsErr: { code: '57014' } }) as never, 'u1', false)).toEqual({ ids: [], readFailed: true })
  })
  it('an ambiguous alias (PGRST116) is a genuine no-employee, not a retryable failure', async () => {
    expect(await getAccessibleDetachmentScope(failing({ empErr: { code: 'PGRST116' } }) as never, 'u1', false)).toEqual({ ids: [], readFailed: false })
  })
  it('a successful read with no employee or no assignment is not a failure; admin is null', async () => {
    expect(await getAccessibleDetachmentScope(failing({ emp: null }) as never, 'u1', false)).toEqual({ ids: [], readFailed: false })
    expect(await getAccessibleDetachmentScope(failing({}) as never, 'u1', false)).toEqual({ ids: [], readFailed: false })
    expect(await getAccessibleDetachmentScope(failing({}) as never, 'u1', true)).toEqual({ ids: null, readFailed: false })
  })
})
