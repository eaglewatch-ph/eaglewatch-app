// Counting online opens of the guide: who is counted, what is written, and that a failure never reaches the page.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const recordGuardPageView = vi.fn(async (..._a: unknown[]) => 'recorded' as const)
vi.mock('@/lib/page-views', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/page-views')>()),
  recordGuardPageView: (...a: unknown[]) => recordGuardPageView(...a),
}))
const client = { marker: 'client' }
const createClient = vi.fn(async () => client)
vi.mock('@/lib/supabase/server', () => ({ createClient: () => createClient() }))
let afterCallbacks: Array<() => Promise<void> | void> = []
vi.mock('next/server', () => ({ after: (fn: () => Promise<void> | void) => afterCallbacks.push(fn) }))

import { recordGuideOpen, shouldRecordGuideOpen } from '../record-open'
import { GUARD_GUIDE_PAGE_KEY, guardGuideTopicPageKey } from '@/lib/page-views'

const flush = async () => {
  for (const fn of afterCallbacks) await fn()
}

beforeEach(() => {
  recordGuardPageView.mockClear()
  recordGuardPageView.mockImplementation(async () => 'recorded')
  createClient.mockClear()
  afterCallbacks = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('keys', () => {
  it('uses guard-guide for the index and guard-guide:<id> per topic', () => {
    expect(GUARD_GUIDE_PAGE_KEY).toBe('guard-guide')
    expect(guardGuideTopicPageKey('day-off')).toBe('guard-guide:day-off')
  })
})

describe('shouldRecordGuideOpen', () => {
  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']]])('counts %j', (roles) => {
    expect(shouldRecordGuideOpen(roles, false)).toBe(true)
  })
  it.each([[['admin']], [['super_admin']], [['department_manager']]])('does not count the admin tier %j', (roles) => {
    expect(shouldRecordGuideOpen(roles, false)).toBe(false)
  })
  it('does not count the admin "view as guard" preview', () => {
    expect(shouldRecordGuideOpen(['admin'], true)).toBe(false)
    expect(shouldRecordGuideOpen(['guard'], true)).toBe(false)
  })
})

describe('recordGuideOpen', () => {
  it('writes for a guard after the response (via after), as the signed-in user, with the page key', async () => {
    await recordGuideOpen({ roles: ['guard'], previewGuard: false, userId: 'u1', pageKey: 'guard-guide' })
    expect(recordGuardPageView).not.toHaveBeenCalled()
    await flush()
    expect(recordGuardPageView).toHaveBeenCalledWith(client, 'u1', 'guard-guide')
  })

  it('writes for a supervisor on a topic', async () => {
    await recordGuideOpen({ roles: ['supervisor', 'guard'], previewGuard: false, userId: 'u2', pageKey: 'guard-guide:sup-vl' })
    await flush()
    expect(recordGuardPageView).toHaveBeenCalledWith(client, 'u2', 'guard-guide:sup-vl')
  })

  it('does nothing for an admin, under the preview, or without a user id', async () => {
    await recordGuideOpen({ roles: ['admin'], previewGuard: false, userId: 'u1', pageKey: 'guard-guide' })
    await recordGuideOpen({ roles: ['admin'], previewGuard: true, userId: 'u1', pageKey: 'guard-guide' })
    await recordGuideOpen({ roles: ['guard'], previewGuard: false, userId: undefined, pageKey: 'guard-guide' })
    await flush()
    expect(createClient).not.toHaveBeenCalled()
    expect(afterCallbacks).toHaveLength(0)
    expect(recordGuardPageView).not.toHaveBeenCalled()
  })

  it('never throws into the page when the write or the client fails', async () => {
    recordGuardPageView.mockRejectedValueOnce(new Error('boom'))
    await recordGuideOpen({ roles: ['guard'], previewGuard: false, userId: 'u1', pageKey: 'guard-guide' })
    await expect(flush()).resolves.toBeUndefined()
    createClient.mockRejectedValueOnce(new Error('no cookies'))
    await expect(recordGuideOpen({ roles: ['guard'], previewGuard: false, userId: 'u1', pageKey: 'guard-guide' })).resolves.toBeUndefined()
    expect(console.warn).toHaveBeenCalled()
  })
})
