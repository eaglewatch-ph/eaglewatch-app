// runSaOpenDutyNudge's email leg: the one-click unsubscribe footer, and a login that opted out of the kind blocking the email
// (the email goes to the SA's single address) while the other login still gets its in-app row.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { verifyUnsubscribeToken } from '@/lib/notifications/unsubscribe-tokens'

const sent: Record<string, unknown>[] = []
const h = vi.hoisted(() => ({ dispatch: { mode: 'legacy' } as { mode: string; recipientIds?: string[] } }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app', 'email'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => h.dispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async (a: Record<string, unknown>) => { sent.push(a); return { ok: true } } }))

import { runSaOpenDutyNudge, NUDGE_KIND } from '@/lib/sa-payroll/open-duty-nudge'

const NOW = new Date('2026-07-02T16:00:00Z')
const SOUNDOFF = { id: 'r1', sa_id: 'sa-1', submitted_at: '2026-07-01T22:00:00Z', type: 'start', status: 'on_duty', shift: null }
const OK = { error: null, status: 200 }

function fakeSb(prefs: Record<string, Record<string, boolean>>, userIds: string[]) {
  const inserted: { recipient_id: string }[] = []
  let uid = ''
  const sb = {
    from: (table: string) => {
      if (table === 'app_settings') return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, ...OK }) }) }) }
      if (table === 'employees') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Ana', user_id: userIds[0], linked_user_ids: userIds.slice(1), email: 'ana@example.test' }, ...OK }) }) }) }
      }
      if (table === 'user_notification_preferences') {
        return { select: () => ({ eq: (_c: string, v: string) => { uid = v; return { maybeSingle: async () => ({ data: prefs[uid] ? { prefs: prefs[uid] } : null, ...OK }) } } }) }
      }
      if (table === 'sa_soundoffs') return { select: () => ({ gte: () => ({ is: () => ({ order: async () => ({ data: [SOUNDOFF], ...OK }) }) }) }) }
      if (table === 'notifications') {
        return {
          select: () => ({ eq: () => ({ gte: async () => ({ data: [], ...OK }) }) }),
          insert: async (row: { recipient_id: string }) => { inserted.push(row); return { error: null } },
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }
  return { sb, inserted }
}

beforeEach(() => { sent.length = 0; h.dispatch = { mode: 'legacy' }; process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'; vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { delete process.env.EMAIL_NOTIFICATIONS_ENABLED })

describe('runSaOpenDutyNudge — email footer and per-kind opt-out', () => {
  it('appends the one-click footer, signed for the first login that got the in-app row', async () => {
    const { sb } = fakeSb({}, ['u1', 'u2'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 2, emailed: 1, errors: 0 })
    const html = String(sent[0].html)
    expect(html).toContain('/notifications/unsubscribe?t=')
    expect(html).toContain('Unsubscribe from this kind')
    const token = /unsubscribe\?t=([^"&]+)/.exec(html)?.[1]
    const v = verifyUnsubscribeToken(decodeURIComponent(token ?? ''))
    expect(v).toMatchObject({ userId: 'u1', kind: NUDGE_KIND })
  })

  it('a second login opted out of the kind: no email, but the other login still gets its in-app row', async () => {
    const { sb, inserted } = fakeSb({ u2: { [NUDGE_KIND]: false } }, ['u1', 'u2'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 1, emailed: 0, errors: 0 })
    expect(inserted.map((r) => r.recipient_id)).toEqual(['u1'])
    expect(sent).toEqual([])
  })

  it('the primary login opted out: no email either, the alias still gets its in-app row', async () => {
    const { sb, inserted } = fakeSb({ u1: { [NUDGE_KIND]: false } }, ['u1', 'u2'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 1, emailed: 0 })
    expect(inserted.map((r) => r.recipient_id)).toEqual(['u2'])
    expect(sent).toEqual([])
  })
})

// Registry routing can return role recipients (an admin) BEFORE the SA's own logins. The email goes to the SA's address only, so the
// signed footer and the opt-out rule must look at the SA's own logins and never at another routed recipient.
describe('runSaOpenDutyNudge — registry audience with a non-SA recipient', () => {
  const tokenUsers = (html: string) => [...html.matchAll(/unsubscribe\?t=([^"&]+)/g)].map((m) => verifyUnsubscribeToken(decodeURIComponent(m[1]))?.userId)
  beforeEach(() => { h.dispatch = { mode: 'registry', recipientIds: ['admin-1', 'u1'] } })

  it('signs the footer for the SA login, never for the admin ahead of it', async () => {
    const { sb, inserted } = fakeSb({}, ['u1'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 2, emailed: 1, errors: 0 })
    expect(inserted.map((r) => r.recipient_id)).toEqual(['admin-1', 'u1'])
    const users = tokenUsers(String(sent[0].html))
    expect(users).toHaveLength(2)
    expect(users.every((u) => u === 'u1')).toBe(true)
  })
  it('only the admin routed: the email still goes, with the unsigned preferences footer', async () => {
    h.dispatch = { mode: 'registry', recipientIds: ['admin-1'] }
    const { sb } = fakeSb({}, ['u1'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 1, emailed: 1 })
    const html = String(sent[0].html)
    expect(html).not.toContain('unsubscribe?t=')
    expect(html).toContain('Manage preferences')
  })
  it("the admin's own opt-out does not stop the SA's email", async () => {
    const { sb, inserted } = fakeSb({ 'admin-1': { [NUDGE_KIND]: false } }, ['u1'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 1, emailed: 1 })
    expect(inserted.map((r) => r.recipient_id)).toEqual(['u1'])
  })
  it("the SA's own opt-out still blocks the email while the admin keeps the row", async () => {
    const { sb, inserted } = fakeSb({ u1: { [NUDGE_KIND]: false } }, ['u1'])
    expect(await runSaOpenDutyNudge(sb, { now: NOW })).toMatchObject({ notified: 1, emailed: 0 })
    expect(inserted.map((r) => r.recipient_id)).toEqual(['admin-1'])
    expect(sent).toEqual([])
  })
})
