// lib/dashboard/__tests__/inbox.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  from: [] as string[], eq: [] as [string, unknown][], rows: [] as unknown[],
  prefs: (async () => ({ data: null, error: null })) as () => Promise<unknown>,   // what the preferences .maybeSingle() resolves/rejects with
  registry: (async () => ({ data: [], error: null })) as () => Promise<unknown>,  // what the notification_registry (mandatory admin kinds) read resolves/rejects with
  registryFilters: [] as [string, unknown][],
  view: null as null | (() => Promise<unknown>),   // when set, what the v_notification_center read resolves/rejects with
  denied: false,                                   // getAdminUserId rejects (role denial)
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn((table: string) => {
      h.from.push(table)
      if (table === 'user_notification_preferences') {
        return { select: () => ({ eq: () => ({ maybeSingle: () => h.prefs() }) }) }
      }
      if (table === 'notification_registry') {
        const r: any = {
          select: () => r,
          eq: (col: string, val: unknown) => { h.registryFilters.push([col, val]); return r },
          in: (col: string, val: unknown) => { h.registryFilters.push([col, val]); return h.registry() },
        }
        return r
      }
      if (table === 'v_notification_center') {
        const c: any = {
          eq: (col: string, val: unknown) => { h.eq.push([col, val]); return c },
          order: () => c,
          limit: () => (h.view ? h.view() : Promise.resolve({ data: h.rows, error: null })),
        }
        return { select: () => c }
      }
      return {
        update: vi.fn(() => ({
          in: vi.fn(async () => ({ data: [{ id: 'a' }, { id: 'b' }], error: null })),
        })),
      }
    }),
  })),
}))
vi.mock('@/lib/dashboard/auth', () => ({
  getAdminUserId: vi.fn(async () => { if (h.denied) throw new Error('forbidden'); return 'test-admin-uid' }),
}))

import { acknowledgeNotifications, restoreNotifications, getInboxItems, getInboxHiddenKinds } from '@/lib/dashboard/actions/inbox'

describe('acknowledgeNotifications', () => {
  it('returns ok + count for a non-empty id list', async () => {
    const result = await acknowledgeNotifications(['a', 'b'])
    expect(result).toEqual({ ok: true, cleared: 2 })
  })
  it('returns ok + 0 for an empty id list (no-op)', async () => {
    const result = await acknowledgeNotifications([])
    expect(result).toEqual({ ok: true, cleared: 0 })
  })
})

describe('restoreNotifications', () => {
  it('returns ok + count for a non-empty id list', async () => {
    const result = await restoreNotifications(['a', 'b'])
    expect(result).toEqual({ ok: true, restored: 2 })
  })
  it('returns ok + 0 for an empty id list (no-op)', async () => {
    const result = await restoreNotifications([])
    expect(result).toEqual({ ok: true, restored: 0 })
  })
})

describe('getInboxItems', () => {
  it('reads the filtered notification-center view, not the raw table, for admin unread rows', async () => {
    h.from.length = 0; h.eq.length = 0
    h.rows = [{ id: 'a', key: 'dar.deadline_missed', priority: 'high', title: 't', body: 'b', detachment_id: null, resource_type: null, resource_id: null, created_at: '2026-10-29T00:00:00Z' }]
    const items = await getInboxItems()
    expect(h.from).toEqual(['v_notification_center'])
    expect(h.eq).toEqual([['source', 'admin'], ['status', 'unread']])
    expect(items![0]).toMatchObject({ id: 'a', type: 'dar.deadline_missed', href: '/dashboard/admin/notifications' })
    expect(items![0]).not.toHaveProperty('key')
  })
  it('a real empty list is [] (a REAL answer: nothing to do)', async () => {
    h.view = null; h.rows = []
    expect(await getInboxItems()).toEqual([])
  })
  it.each([
    ['a returned error', async () => ({ data: null, error: { code: 'XX000', message: 'boom' } })],
    ['a status-0 network failure', async () => ({ data: null, error: { message: 'fetch failed' }, status: 0 })],
    ['status 0 without an error object', async () => ({ data: null, error: null, status: 0 })],
    ['a rejected request', async () => { throw new Error('boom') }],
  ])('%s => null (unknown), never [], logged with constant text', async (_n, read) => {
    h.view = read as () => Promise<unknown>
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getInboxItems()).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(spy.mock.calls)).not.toContain('boom')
    spy.mockRestore()
    h.view = null
  })
  it('a role denial still throws (the gate sits outside the try)', async () => {
    h.denied = true
    await expect(getInboxItems()).rejects.toThrow('forbidden')
    h.denied = false
  })
})

describe('getInboxHiddenKinds (strict: unknown is null, never [])', () => {
  beforeEach(() => { h.registry = async () => ({ data: [], error: null }); h.registryFilters.length = 0 })
  it('returns the optional kinds the admin switched off, nothing else', async () => {
    h.prefs = async () => ({ data: { prefs: { 'sa_payroll.period_digest': false, 'dar.deadline_missed': false, 'training.invite_sent': true } }, error: null })
    expect(await getInboxHiddenKinds()).toEqual(['sa_payroll.period_digest'])
  })
  it('never hides a kind the registry marks mandatory, even when the admin switched it off (R1-B1: bell, list and live card agree)', async () => {
    h.prefs = async () => ({ data: { prefs: { 'sa_payroll.period_digest': false, 'training.invite_sent': false } }, error: null })
    h.registry = async () => ({ data: [{ key: 'sa_payroll.period_digest' }], error: null })
    expect(await getInboxHiddenKinds()).toEqual(['training.invite_sent'])
    expect(h.registryFilters).toContainEqual(['source', 'admin'])
    expect(h.registryFilters).toContainEqual(['mandatory', true])
  })
  it.each([
    ['a returned error', async () => ({ data: null, error: { code: 'XX000', message: 'boom' } })],
    ['a status-0 network failure', async () => ({ data: null, error: { message: 'fetch failed' }, status: 0 })],
    ['a rejected request', async () => { throw new Error('boom') }],
  ])('the registry read failing (%s) => null (unknown), never the unfiltered list', async (_n, read) => {
    h.prefs = async () => ({ data: { prefs: { 'sa_payroll.period_digest': false } }, error: null })
    h.registry = read as () => Promise<unknown>
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getInboxHiddenKinds()).toBeNull()
    expect(JSON.stringify(spy.mock.calls)).not.toContain('boom')
    spy.mockRestore()
  })
  it('nothing switched off => no registry read at all', async () => {
    h.prefs = async () => ({ data: { prefs: {} }, error: null })
    h.registry = async () => { throw new Error('should not be called') }
    expect(await getInboxHiddenKinds()).toEqual([])
  })
  it('no preferences row is a REAL answer: nothing switched off', async () => {
    h.prefs = async () => ({ data: null, error: null })
    expect(await getInboxHiddenKinds()).toEqual([])
  })
  it.each([
    ['a returned error', async () => ({ data: null, error: { code: 'XX000', message: 'boom' } })],
    ['a status-0 network failure', async () => ({ data: null, error: { message: 'fetch failed' }, status: 0 })],
    ['status 0 without an error object', async () => ({ data: null, error: null, status: 0 })],
    ['a rejected request', async () => { throw new Error('boom') }],
  ])('%s => null (unknown), logged with constant text', async (_n, read) => {
    h.prefs = read as () => Promise<unknown>
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getInboxHiddenKinds()).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(spy.mock.calls)).not.toContain('boom')
    spy.mockRestore()
  })
})
