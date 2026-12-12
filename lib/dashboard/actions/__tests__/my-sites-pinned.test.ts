// lib/dashboard/actions/__tests__/my-sites-pinned.test.ts
//
// getPinnedDetachments shape / order / error contract and the pin/unpin RPC
// contract, against a fake Supabase client (no DB). The RPCs themselves are
// proven against Postgres in the PR (supabase/migrations/20261009170000_*).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const USER = { id: 'user-1' }

type Resp = { data?: unknown; error?: unknown }
const state: {
  user: { id: string } | null
  prefs: Resp
  detachments: Resp
  upsert: Resp
  upsertCalls: unknown[]
  rpc: Resp
  rpcCalls: Array<[string, unknown]>
  allowed: boolean
} = { user: USER, prefs: {}, detachments: {}, upsert: {}, upsertCalls: [], rpc: {}, rpcCalls: [], allowed: true }

vi.mock('@/lib/auth', () => ({ getAuthUser: async () => state.user }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: state.allowed }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: state.user } }) },
    rpc: async (fn: string, args: unknown) => {
      state.rpcCalls.push([fn, args])
      return { data: null, error: null, ...state.rpc }
    },
    from: (table: string) => {
      if (table === 'dashboard_user_prefs') {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null, ...state.prefs }) }),
          }),
          upsert: async (row: unknown) => {
            state.upsertCalls.push(row)
            return { error: null, ...state.upsert }
          },
        }
      }
      if (table === 'detachments') {
        return {
          select: () => ({ in: async () => ({ data: [], error: null, ...state.detachments }) }),
        }
      }
      throw new Error('unexpected table ' + table)
    },
  }),
}))

import {
  getPinnedDetachments,
  getPinnedDetachmentIds,
  readPinnedDetachmentIds,
  pinDetachment,
  unpinDetachment,
} from '../my-sites'

beforeEach(() => {
  state.user = USER
  state.prefs = {}
  state.detachments = {}
  state.upsert = {}
  state.upsertCalls = []
  state.rpc = {}
  state.rpcCalls = []
  state.allowed = true
})

describe('getPinnedDetachments', () => {
  it('returns [] when unauthenticated', async () => {
    state.user = null
    expect(await getPinnedDetachments()).toEqual([])
  })

  it('returns [] with no prefs row / no pins', async () => {
    state.prefs = { data: null }
    expect(await getPinnedDetachments()).toEqual([])
    state.prefs = { data: { pinned_detachments: [] } }
    expect(await getPinnedDetachments()).toEqual([])
  })

  it('returns { id, name, city, area, client_name } in PIN order, dropping deleted ids', async () => {
    state.prefs = { data: { pinned_detachments: ['c', 'gone', 'a', 'b'] } }
    state.detachments = {
      // DB order differs from pin order
      data: [
        { id: 'a', name: 'Alpha', city: 'Makati', area: 'NCR', clients: { name: 'ACME' } },
        { id: 'b', name: 'Bravo', city: null, area: null, clients: { name: 'Beta Corp' } },
        { id: 'c', name: 'Charlie', city: 'Cebu', area: 'VIS', clients: { name: 'Gamma' } },
      ],
    }
    expect(await getPinnedDetachments()).toEqual([
      { id: 'c', name: 'Charlie', city: 'Cebu', area: 'VIS', client_name: 'Gamma' },
      { id: 'a', name: 'Alpha', city: 'Makati', area: 'NCR', client_name: 'ACME' },
      { id: 'b', name: 'Bravo', city: null, area: null, client_name: 'Beta Corp' },
    ])
  })

  it('keeps sites whose client is null (client_name null)', async () => {
    state.prefs = { data: { pinned_detachments: ['a', 'b'] } }
    state.detachments = {
      data: [
        { id: 'a', name: 'Alpha', city: 'X', area: 'Y', clients: null },
        { id: 'b', name: 'Bravo', city: 'X', area: 'Y', clients: [] },
      ],
    }
    const res = await getPinnedDetachments()
    expect(res.map((r) => [r.id, r.client_name])).toEqual([['a', null], ['b', null]])
  })

  it('throws when the prefs read errors (does not return [])', async () => {
    state.prefs = { data: null, error: { message: 'boom' } }
    await expect(getPinnedDetachments()).rejects.toThrow()
  })

  it('throws when the detachments read errors (does not return [])', async () => {
    state.prefs = { data: { pinned_detachments: ['a'] } }
    state.detachments = { data: null, error: { message: 'boom' } }
    await expect(getPinnedDetachments()).rejects.toThrow()
  })
})

describe('getPinnedDetachmentIds (never-throw contract)', () => {
  it('returns [] on a prefs read error instead of throwing', async () => {
    state.prefs = { data: null, error: { message: 'boom' } }
    await expect(getPinnedDetachmentIds()).resolves.toEqual([])
  })

  it('returns ids in order', async () => {
    state.prefs = { data: { pinned_detachments: ['b', 'a'] } }
    await expect(getPinnedDetachmentIds()).resolves.toEqual(['b', 'a'])
  })
})

describe('readPinnedDetachmentIds (fail-closed contract)', () => {
  it('THROWS a readable error on a prefs read error — a failed read must never look like "no pins"', async () => {
    state.prefs = { data: null, error: { message: 'boom' } }
    await expect(readPinnedDetachmentIds()).rejects.toThrow(/^Could not read your pinned sites: boom/)
  })

  it('also throws on a transport failure (status 0, empty message)', async () => {
    state.prefs = { data: null, error: { message: '', status: 0 } }
    await expect(readPinnedDetachmentIds()).rejects.toThrow(/^Could not read your pinned sites: /)
  })

  it('returns [] when unauthenticated, with no row, and with an empty pin list', async () => {
    state.user = null
    await expect(readPinnedDetachmentIds()).resolves.toEqual([])
    state.user = USER
    state.prefs = { data: null }
    await expect(readPinnedDetachmentIds()).resolves.toEqual([])
    state.prefs = { data: { pinned_detachments: [] } }
    await expect(readPinnedDetachmentIds()).resolves.toEqual([])
  })

  it('returns ids in pin order', async () => {
    state.prefs = { data: { pinned_detachments: ['b', 'a'] } }
    await expect(readPinnedDetachmentIds()).resolves.toEqual(['b', 'a'])
  })
})

const A = '00000000-0000-0000-0000-00000000000a'
const B = '00000000-0000-0000-0000-00000000000b'

describe('pinDetachment / unpinDetachment — one atomic RPC per click', () => {
  it('pin calls pin_detachment with the id and returns the array the database now holds', async () => {
    state.rpc = { data: [A, B] }
    expect(await pinDetachment(B)).toEqual({ ok: true, pinned: [A, B] })
    expect(state.rpcCalls).toEqual([['pin_detachment', { p_detachment_id: B }]])
  })

  it('unpin calls unpin_detachment and returns the array the database now holds', async () => {
    state.rpc = { data: [] }
    expect(await unpinDetachment(A)).toEqual({ ok: true, pinned: [] })
    expect(state.rpcCalls).toEqual([['unpin_detachment', { p_detachment_id: A }]])
  })

  it('never reads and rewrites the array itself (the lost-update race)', async () => {
    state.rpc = { data: [A] }
    await pinDetachment(A)
    await unpinDetachment(A)
    expect(state.upsertCalls).toEqual([])
  })

  it('a NULL from pin_detachment is the cap — worded with the same limit the SQL enforces', async () => {
    state.rpc = { data: null }
    const res = await pinDetachment(A)
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/20261009170000_pin_detachment_atomic.sql'),
      'utf8',
    )
    const sqlMax = Number(sql.match(/c_max constant int := (\d+);/)![1])
    expect(res).toEqual({ error: `You can pin up to ${sqlMax} sites. Unpin one first.` })
  })

  it('a database error is reported, never a false success', async () => {
    state.rpc = { error: { message: 'boom' } }
    expect(await pinDetachment(A)).toEqual({ error: 'Failed to pin.' })
    expect(await unpinDetachment(A)).toEqual({ error: 'Failed to unpin.' })
  })

  it('a malformed id, a signed-out caller or a rate-limited caller never reaches the database', async () => {
    expect(await pinDetachment('a')).toEqual({ error: 'Invalid detachment id.' })
    state.user = null
    expect(await pinDetachment(A)).toEqual({ error: 'Not signed in.' })
    state.user = USER
    state.allowed = false
    expect(await unpinDetachment(A)).toEqual({ error: 'limited' })
    expect(state.rpcCalls).toEqual([])
  })
})
