import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  meta: vi.fn(),
  metaStrict: vi.fn(),
  single: vi.fn(),
  resolveAudience: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('../registry', () => ({ getNotificationMeta: h.meta, getNotificationMetaStrict: h.metaStrict }))
vi.mock('../resolve-audience', () => ({ resolveAudience: h.resolveAudience }))
vi.mock('../email', () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('../email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'admin_notifications') {
        const q = { insert: () => q, select: () => q, single: h.single, update: () => q, eq: async () => ({ error: null }) }
        return q
      }
      // profiles / prefs lookups on the legacy path
      const q = { select: () => q, overlaps: () => q, in: () => q, eq: async () => ({ data: [], error: null }) }
      return q
    },
  }),
}))

import { notifyAdmins } from '../admin-notify'

const input = { type: 'x.kind', priority: 'high' as const, title: 't', body: 'b', allFailed: 'caller-retries' as const }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.single.mockResolvedValue({ data: { id: 'row-1' }, error: null })
  h.resolveAudience.mockResolvedValue([])
  h.meta.mockResolvedValue({ enabled: true, channels: ['in_app'], audience: [{ t: 'all_admins' }] })
  h.metaStrict.mockResolvedValue({ enabled: true, channels: ['in_app'], audience: [{ t: 'all_admins' }] })
})

describe('notifyAdmins result', () => {
  it('registry kind disabled ⇒ inAppExpected false, no row', async () => {
    h.meta.mockResolvedValue({ enabled: false, channels: ['in_app'], audience: [] })
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false })
    expect(h.single).not.toHaveBeenCalled()
  })
  it('in_app channel + insert ok ⇒ the row id', async () => {
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
  })
  it('in_app channel + insert error ⇒ inAppExpected true, null id', async () => {
    h.single.mockResolvedValue({ data: null, error: { message: 'rls' } })
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: true, inAppRowId: null, emailSent: false })
  })
  it('in_app channel restricted away ⇒ inAppExpected false', async () => {
    expect(await notifyAdmins({ ...input, restrictChannels: ['email'] })).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false })
  })
  it('legacy retain path ⇒ returns its row id', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['in_app'], audience: [{ t: 'retain' }] })
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
  })
  it('legacy retain path + insert error ⇒ inAppExpected true, null id', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['in_app'], audience: [{ t: 'retain' }] })
    h.single.mockResolvedValue({ data: null, error: { message: 'rls' } })
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: true, inAppRowId: null, emailSent: false })
  })
})

describe('notifyAdmins strictRegistry opt-in (#1920)', () => {
  it('reads the registry strictly: a failed read THROWS, nothing is written', async () => {
    h.metaStrict.mockRejectedValue(new Error('notification registry read failed'))
    await expect(notifyAdmins({ ...input, strictRegistry: true })).rejects.toThrow('notification registry read failed')
    expect(h.single).not.toHaveBeenCalled()
    expect(h.meta).not.toHaveBeenCalled()
  })
  it('a good strict read behaves like the normal path', async () => {
    expect(await notifyAdmins({ ...input, strictRegistry: true })).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(h.meta).not.toHaveBeenCalled()
  })
  it('without the opt-in the lenient reader is used (unchanged behaviour)', async () => {
    await notifyAdmins(input)
    expect(h.metaStrict).not.toHaveBeenCalled()
  })
})
