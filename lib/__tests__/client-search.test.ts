import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

const m = vi.hoisted(() => ({
  calls: [] as { table: string; ops: [string, ...unknown[]][] }[],
  results: [] as { data: unknown[] | null; error?: unknown }[],
  requireSaOrAdmin: vi.fn(async () => ({})),
  roles: ['admin'] as string[],
}))

// A thenable chain recorder: every builder method records itself and returns the chain; awaiting it
// resolves with the next queued result (empty by default).
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      const call = { table, ops: [] as [string, ...unknown[]][] }
      m.calls.push(call)
      const chain: Record<string, unknown> = {}
      for (const op of ['select', 'ilike', 'or', 'in', 'eq', 'neq', 'not', 'is', 'order', 'limit']) {
        chain[op] = (...args: unknown[]) => { call.ops.push([op, ...args]); return chain }
      }
      chain.then = (resolve: (v: unknown) => unknown) => resolve(m.results.shift() ?? { data: [] })
      return chain
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: m.requireSaOrAdmin, getMyActiveRoles: async () => m.roles, requireUser: async () => ({}) }))

import { searchClients } from '../client-search'
import { searchDetachments } from '../detachment-search'

const opsOf = (i: number) => m.calls[i].ops
beforeEach(() => {
  m.calls.length = 0
  m.results.length = 0
  m.requireSaOrAdmin.mockReset()
  m.requireSaOrAdmin.mockResolvedValue({})
  m.roles = ['admin']
})

describe('searchClients', () => {
  it.each([['name', 0], ['exact Client ID', 1]])('a failed %s read throws a fixed error and logs a constant message (B2-8)', async (_which, failing) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = { message: 'permission denied for table clients', code: '42501' }
    m.results.push(...[0, 1].map((i) => (i === failing ? { data: null, error: boom } : { data: [], error: null })))
    await expect(searchClients('53')).rejects.toThrow('Company search failed')
    expect(err).toHaveBeenCalledWith('[searchClients] read failed', { error: boom })
    err.mockRestore()
  })
  it('a digit token matches the Client ID as well as the name', async () => {
    await searchClients('53')
    expect(m.calls[0].table).toBe('clients')
    expect(opsOf(0)).toContainEqual(['or', 'name.ilike.%53%,client_number.eq.53'])
  })

  it('"053" is read as Client ID 53', async () => {
    await searchClients('053')
    expect(opsOf(0)).toContainEqual(['or', 'name.ilike.%053%,client_number.eq.53'])
  })

  it('a name token only uses ilike', async () => {
    await searchClients('omega')
    expect(opsOf(0)).toContainEqual(['ilike', 'name', '%omega%'])
    expect(opsOf(0).some(([op]) => op === 'or')).toBe(false)
    expect(m.calls).toHaveLength(1) // no exact-number lookup without a digit token
  })

  it('an out-of-range digit token falls back to name only', async () => {
    await searchClients('99999999999')
    expect(opsOf(0).some(([op]) => op === 'or')).toBe(false)
  })

  it('ANDs every token and caps the rows by name', async () => {
    await searchClients('omega 53', { limit: 8 })
    expect(opsOf(0)).toContainEqual(['ilike', 'name', '%omega%'])
    expect(opsOf(0)).toContainEqual(['or', 'name.ilike.%53%,client_number.eq.53'])
    expect(opsOf(0)).toContainEqual(['order', 'name'])
    expect(opsOf(0)).toContainEqual(['limit', 8])
  })

  it('returns [] for a blank query without touching the database', async () => {
    expect(await searchClients('   ')).toEqual([])
    expect(m.calls).toHaveLength(0)
  })

  it('puts the exact Client ID match first, then name order, deduped', async () => {
    m.results.push({ data: [
      { id: 'a', name: 'Alpha 153', client_number: 7 },
      { id: 'b', name: 'Omega Healthcare', client_number: 53 },
    ] })
    m.results.push({ data: [{ id: 'b', name: 'Omega Healthcare', client_number: 53 }] })
    const res = await searchClients('53')
    expect(opsOf(1)).toContainEqual(['in', 'client_number', [53]])
    expect(res).toEqual([
      { id: 'b', name: 'Omega Healthcare', client_number: 53 },
      { id: 'a', name: 'Alpha 153', client_number: 7 },
    ])
  })

  it('caps the merged list at the limit', async () => {
    m.results.push({ data: [
      { id: 'a', name: 'A', client_number: null }, { id: 'c', name: 'C', client_number: null },
    ] })
    m.results.push({ data: [{ id: 'b', name: 'B', client_number: 5 }] })
    const res = await searchClients('5', { limit: 2 })
    expect(res.map((r) => r.id)).toEqual(['b', 'a'])
  })

  // searchDetachments additionally admits supervisors (#2414), so it no longer shares searchClients' refusal; it
  // gates on the active roles instead. Both still refuse a caller with no allowed role and query nothing.
  it('refuses a caller who is not allowed', async () => {
    const refusal = new Error('NEXT_REDIRECT')
    m.requireSaOrAdmin.mockRejectedValue(refusal)
    m.roles = []
    await expect(searchClients('53')).rejects.toBe(refusal)
    await expect(searchDetachments('53')).rejects.toThrow(/^Forbidden/)
    expect(m.calls).toHaveLength(0)
  })
})

describe('searchDetachments client path', () => {
  it('a digit token also matches clients.client_number', async () => {
    await searchDetachments('53')
    const clientCall = m.calls.find((c) => c.table === 'clients')!
    expect(clientCall.ops).toContainEqual(['or', 'name.ilike.%53%,client_number.eq.53'])
  })

  it('"053" matches Client ID 53', async () => {
    await searchDetachments('053')
    const clientCall = m.calls.find((c) => c.table === 'clients')!
    expect(clientCall.ops).toContainEqual(['or', 'name.ilike.%053%,client_number.eq.53'])
  })

  it('a name token keeps the plain ilike', async () => {
    await searchDetachments('omega')
    const clientCall = m.calls.find((c) => c.table === 'clients')!
    expect(clientCall.ops).toContainEqual(['ilike', 'name', '%omega%'])
    expect(clientCall.ops.some(([op]) => op === 'or')).toBe(false)
  })
})
