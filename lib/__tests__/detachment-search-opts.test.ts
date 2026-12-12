import { describe, it, expect, vi, beforeEach } from 'vitest'

// searchDetachments' new grouping filters (Task 16): excludeIds, onlyTopLevel, notMainOffice.
// A recording fake query builder asserts each filter reaches the detachments query.

type Call = { table: string; method: string; args: unknown[] }
const rec = vi.hoisted(() => ({
  calls: [] as { table: string; method: string; args: unknown[] }[],
  roles: ['admin'] as string[],
  signedOut: false,
  detachmentRows: [] as unknown[],
  detachmentRow: null as unknown,
}))

// requireUser mirrors the real one (lib/auth.ts): a signed-out caller is redirected to /login (a thrown NEXT_REDIRECT).
vi.mock('@/lib/auth', () => ({
  getMyActiveRoles: vi.fn(async () => rec.roles),
  requireUser: vi.fn(async () => {
    if (rec.signedOut) throw new Error('NEXT_REDIRECT')
    return { id: 'u' }
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'or', 'neq', 'eq', 'in', 'not', 'is', 'ilike', 'order', 'limit']) {
        b[m] = (...args: unknown[]) => { rec.calls.push({ table, method: m, args }); return b }
      }
      b.maybeSingle = () => Promise.resolve({ data: rec.detachmentRow })
      b.then = (resolve: (v: unknown) => void) => resolve({ data: table === 'detachments' ? rec.detachmentRows : [] })
      return b
    },
  })),
}))

import { searchDetachments, getDetachmentById } from '../detachment-search'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const detCalls = (): Call[] => rec.calls.filter((c) => c.table === 'detachments')
const has = (method: string, ...args: unknown[]) =>
  detCalls().some((c) => c.method === method && JSON.stringify(c.args) === JSON.stringify(args))

beforeEach(() => { rec.calls.length = 0; rec.roles = ['admin']; rec.signedOut = false; rec.detachmentRows = []; rec.detachmentRow = null })

describe('searchDetachments grouping filters', () => {
  it('no grouping opts: none of the three filters is applied', async () => {
    await searchDetachments('alpha')
    expect(detCalls().some((c) => c.method === 'not' || c.method === 'is')).toBe(false)
    expect(has('eq', 'is_main_office', false)).toBe(false)
  })

  it('excludeIds excludes those ids from the results', async () => {
    await searchDetachments('alpha', { excludeIds: [A, B] })
    expect(has('not', 'id', 'in', `(${A},${B})`)).toBe(true)
  })

  it('excludeIds is capped at 20 ids and ignores anything that is not a uuid', async () => {
    const many = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    await searchDetachments('alpha', { excludeIds: [...many, 'x),id.neq.(y'] })
    const call = detCalls().find((c) => c.method === 'not')
    expect(call).toBeDefined()
    const list = String(call!.args[2]).slice(1, -1).split(',')
    expect(list).toHaveLength(20)
    expect(list.every((id) => /^[0-9a-f-]{36}$/.test(id))).toBe(true)
  })

  it('an empty or all-invalid excludeIds adds no filter', async () => {
    await searchDetachments('alpha', { excludeIds: [] })
    await searchDetachments('alpha', { excludeIds: ['not-a-uuid'] })
    expect(detCalls().some((c) => c.method === 'not')).toBe(false)
  })

  it('onlyTopLevel restricts to detachments without a main detachment', async () => {
    await searchDetachments('alpha', { onlyTopLevel: true })
    expect(has('is', 'parent_detachment_id', null)).toBe(true)
  })

  it('notMainOffice excludes the Eaglewatch main office', async () => {
    await searchDetachments('alpha', { notMainOffice: true })
    expect(has('eq', 'is_main_office', false)).toBe(true)
  })

  it('the filters reach the client-name path too (both detachment queries)', async () => {
    rec.calls.length = 0
    // clients lookup returns a hit so the second detachments query runs
    const { createClient } = await import('@/lib/supabase/server')
    ;(createClient as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      from: (table: string) => {
        const b: Record<string, unknown> = {}
        for (const m of ['select', 'or', 'neq', 'eq', 'in', 'not', 'is', 'ilike', 'order', 'limit']) {
          b[m] = (...args: unknown[]) => { rec.calls.push({ table, method: m, args }); return b }
        }
        b.then = (resolve: (v: unknown) => void) => resolve({ data: table === 'clients' ? [{ id: 'c1' }] : [] })
        return b
      },
    }))
    await searchDetachments('globe', { onlyTopLevel: true, notMainOffice: true, excludeIds: [A] })
    expect(detCalls().filter((c) => c.method === 'is')).toHaveLength(2)
    expect(detCalls().filter((c) => c.method === 'not')).toHaveLength(2)
    expect(detCalls().filter((c) => c.method === 'eq' && c.args[0] === 'is_main_office')).toHaveLength(2)
  })
})

describe('searchDetachments area filter', () => {
  it('area restricts to that area', async () => {
    await searchDetachments('alpha', { area: 'Luzon' })
    expect(has('eq', 'area', 'Luzon')).toBe(true)
  })
  it('no area: no area filter', async () => {
    await searchDetachments('alpha')
    expect(detCalls().some((c) => c.method === 'eq' && c.args[0] === 'area')).toBe(false)
  })
})

describe('searchDetachments role gate', () => {
  // Bug #2414: a supervisor-only account could not file "On Duty - Borrowed" because the picker's search threw
  // 'Forbidden: SA or admin role required' (a 500, no results).
  it('a supervisor-only account can search detachments', async () => {
    rec.roles = ['supervisor']
    rec.detachmentRows = [{ id: 'd1', name: 'Alpha Mall', clients: { name: 'Globe' } }]

    const rows = await searchDetachments('abc')
    expect(rows.map((r) => r.id)).toEqual(['d1'])
  })

  it('admin and sa accounts can still search detachments', async () => {
    for (const roles of [['admin'], ['sa']]) {
      rec.roles = roles
      await expect(searchDetachments('abc')).resolves.toBeDefined()
    }
  })

  // Without the deny case the gate could be dropped entirely and every signed-in guard could read detachments.
  it('a guard-only or role-less (signed-out) session is refused and queries nothing', async () => {
    for (const roles of [['guard'], []]) {
      rec.roles = roles
      await expect(searchDetachments('abc')).rejects.toThrow(/^Forbidden/)
    }
    expect(rec.calls).toHaveLength(0)
  })
})

describe('getDetachmentById role gate', () => {
  // DetachmentPicker calls getDetachmentById after every pick; a supervisor got Forbidden (a server-action error per pick).
  it('a supervisor-only account gets the row', async () => {
    rec.roles = ['supervisor']
    rec.detachmentRow = { id: 'd1', name: 'Alpha Mall', clients: { name: 'Globe' } }
    const row = await getDetachmentById('d1')
    expect(row?.id).toBe('d1')
  })

  it('a guard-only account is refused and queries nothing', async () => {
    rec.roles = ['guard']
    await expect(getDetachmentById('d1')).rejects.toThrow(/^Forbidden/)
    expect(rec.calls).toHaveLength(0)
  })
})

describe('detachment search signed-out callers', () => {
  // The old gate (requireSaOrAdmin) redirected a signed-out caller to /login; throwing Forbidden instead would leave
  // them on the page with a server-action error.
  it('searchDetachments and getDetachmentById redirect a signed-out caller and query nothing', async () => {
    rec.signedOut = true
    rec.roles = []
    await expect(searchDetachments('abc')).rejects.toThrow('NEXT_REDIRECT')
    await expect(getDetachmentById('d1')).rejects.toThrow('NEXT_REDIRECT')
    expect(rec.calls).toHaveLength(0)
  })
})
