import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// R1-B2: the Companies page hands ClientsTable the client groups for its Group picker, filter and CSV. PostgREST caps a plain
// select at 1,000 rows (hard rule h18), so the read must be paged (fetchAllRows) and a failed page must surface as
// groupsUnavailable, never as a silently short or empty list. The fake db caps any un-ranged read at 1,000 rows, like PostgREST.

const mocks = vi.hoisted(() => ({
  tables: {} as Record<string, { id: string; name?: string }[]>,
  failTable: null as string | null,
  clientGroupCalls: [] as string[],
  noClientsSection: false,
}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))

// The company rows (with their contact details) are read with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => {
      if (table !== 'clients') throw new Error(`unexpected server read of ${table}`)
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.order = async () => ({ data: mocks.tables.clients ?? [], error: null })
      return q
    },
  })),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      if (table === 'clients') throw new Error('unexpected read of clients on the login client')
      const rows = () => mocks.tables[table] ?? []
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.order = (col: string) => { if (table === 'client_groups') mocks.clientGroupCalls.push(`order:${col}`); return q }
      q.not = () => q
      q.range = async (from: number, to: number) => {
        if (table === 'client_groups') mocks.clientGroupCalls.push(`range:${from}-${to}`)
        if (mocks.failTable === table) return { data: null, error: { message: 'boom', code: 'XX000' }, status: 500 }
        return { data: rows().slice(from, to + 1), error: null, status: 200 }
      }
      // A plain await (no .range) is capped at 1,000 rows by PostgREST.
      q.then = (res: (v: unknown) => unknown) => {
        if (table === 'client_groups') mocks.clientGroupCalls.push('plain')
        return res(mocks.failTable === table ? { data: null, error: { message: 'boom' } } : { data: rows().slice(0, 1000), error: null })
      }
      return q
    },
  })),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isAdmin: true })), canEditSection: () => true,
  canViewSection: (_access: unknown, section: string) => !(mocks.noClientsSection && section === 'clients'),
}))
vi.mock('../load-head-sas', () => ({ loadHeadSasByClient: vi.fn(async () => ({})) }))
vi.mock('../ClientsTable', () => ({ default: () => null }))

import { createAdminClient } from '@/lib/supabase/admin'
import ClientsPage from '../page'
import ClientsTable from '../ClientsTable'

/** The ClientsTable element's props, wherever the page nests it. */
function tableProps(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null
  const el = node as ReactElement<{ children?: unknown }>
  if (el.type === ClientsTable) return el.props as Record<string, unknown>
  const kids = el.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const found = tableProps(k)
    if (found) return found
  }
  return null
}

beforeEach(() => {
  mocks.tables = {}
  mocks.failTable = null
  mocks.clientGroupCalls = []
  mocks.noClientsSection = false
  vi.mocked(createAdminClient).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('Companies page reads client groups through the paged reader', () => {
  it('passes every group when there are more than 1,000 (a plain select would stop at 1,000)', async () => {
    mocks.tables.client_groups = Array.from({ length: 1500 }, (_, i) => ({ id: `g${String(i).padStart(4, '0')}`, name: `Group ${i}` }))
    const props = tableProps(await ClientsPage())
    expect((props?.groups as unknown[]).length).toBe(1500)
    expect(props?.groupsUnavailable).toBe(false)
    expect(mocks.clientGroupCalls).not.toContain('plain')
    expect(mocks.clientGroupCalls).toEqual(expect.arrayContaining(['order:name', 'order:id', 'range:0-999', 'range:1000-1999']))
  })
  it('a failed groups read turns the groups off (groupsUnavailable), never an empty list posing as "no groups"', async () => {
    mocks.tables.client_groups = [{ id: 'g1', name: 'Only' }]
    mocks.failTable = 'client_groups'
    const props = tableProps(await ClientsPage())
    expect(props?.groupsUnavailable).toBe(true)
    expect(props?.groups).toEqual([])
    expect(console.error).toHaveBeenCalledWith('[companies] client groups read failed', expect.anything())
  })
})

describe('Companies page checks the Clients section itself', () => {
  it('redirects an admin without the section and never asks the server client for a row', async () => {
    mocks.noClientsSection = true
    await expect(ClientsPage()).rejects.toThrow('redirect /dashboard')
    expect(createAdminClient).not.toHaveBeenCalled()
  })
})
