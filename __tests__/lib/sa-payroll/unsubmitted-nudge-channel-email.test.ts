// sendUnsubmittedNudge honours the login's saved channel_email=false (the in-app card still goes).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const sent: unknown[] = []
const h = vi.hoisted(() => ({ dispatch: { mode: 'legacy' } as { mode: string; recipientIds?: string[] } }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app', 'email'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => h.dispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async (a: unknown) => { sent.push(a); return { ok: true } } }))

import { loginEmailOff, sendUnsubmittedNudge, type NudgePeriod } from '@/lib/sa-payroll/unsubmitted-nudge'
import { UNSUBMITTED_NUDGE_KIND } from '@/lib/sa-payroll/unsubmitted-shared'
import { verifyUnsubscribeToken } from '@/lib/notifications/unsubscribe-tokens'

const PERIOD: NudgePeriod = { periodId: 'p1', periodCode: '1426', startDate: '2026-07-16', endDate: '2026-07-31', deadline: '2026-08-03', overdue: false }

function run(rows: Record<string, { channel_email?: boolean | null; prefs?: Record<string, boolean> }>, userIds = ['u1', 'u2']) {
  const inserted: unknown[] = []
  let uid = ''
  const sb = {
    from: (table: string) => table === 'notifications'
      ? { insert: async (row: unknown) => { inserted.push(row); return { error: null } } }
      : { select: () => ({ eq: (_c: string, v: string) => { uid = v; return { maybeSingle: async () => ({ data: rows[uid] ?? null, error: null, status: 200 }) } } }) },
  }
  const out = sendUnsubmittedNudge(sb, { saId: 'sa-1', saName: 'SA One', saEmail: 'sa@example.test', userIds, periods: [PERIOD], alreadyNudged: new Set() })
  return { out, inserted }
}

beforeEach(() => { sent.length = 0; h.dispatch = { mode: 'legacy' }; process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true' })
afterEach(() => { delete process.env.EMAIL_NOTIFICATIONS_ENABLED })

describe('loginEmailOff', () => {
  it('only an explicit false is off', () => {
    expect(loginEmailOff({ channel_email: false })).toBe(true)
    expect(loginEmailOff({ channel_email: true })).toBe(false)
    expect(loginEmailOff({})).toBe(false)
    expect(loginEmailOff(null)).toBe(false)
  })
})

describe('sendUnsubmittedNudge — channel_email', () => {
  it('control: no saved choice -> card + email', async () => {
    const { out } = run({})
    expect(await out).toMatchObject({ notified: 2, emailed: 1 })
    expect(sent).toHaveLength(1)
  })
  it('channel_email=false -> the card still goes, no email', async () => {
    const { out, inserted } = run({ u1: { channel_email: false }, u2: { channel_email: false } })
    expect(await out).toMatchObject({ notified: 2, emailed: 0 })
    expect(inserted).toHaveLength(2)
    expect(sent).toEqual([])
  })
  it('a linked alias with email off blocks the one address', async () => {
    const { out } = run({ u2: { channel_email: false } })
    expect(await out).toMatchObject({ notified: 2, emailed: 0 })
    expect(sent).toEqual([])
  })
})

describe('sendUnsubmittedNudge — footer and per-kind opt-out', () => {
  it('appends the one-click footer, signed for the first login that got the card', async () => {
    const { out } = run({})
    await out
    const html = String((sent[0] as { html: string }).html)
    expect(html).toContain('Unsubscribe from this kind')
    const token = /unsubscribe\?t=([^"&]+)/.exec(html)?.[1]
    expect(verifyUnsubscribeToken(decodeURIComponent(token ?? ''))).toMatchObject({ userId: 'u1', kind: UNSUBMITTED_NUDGE_KIND })
  })
  it('a second login opted out of the kind: no email, the other login still gets its card', async () => {
    const { out, inserted } = run({ u2: { prefs: { [UNSUBMITTED_NUDGE_KIND]: false } } })
    expect(await out).toMatchObject({ notified: 1, emailed: 0, skipped: null })
    expect(inserted).toHaveLength(1)
    expect((inserted[0] as { recipient_id: string }).recipient_id).toBe('u1')
    expect(sent).toEqual([])
  })
  it('every login opted out of the kind -> opted_out, nothing sent', async () => {
    const { out } = run({ u1: { prefs: { [UNSUBMITTED_NUDGE_KIND]: false } }, u2: { prefs: { [UNSUBMITTED_NUDGE_KIND]: false } } })
    expect(await out).toMatchObject({ notified: 0, emailed: 0, skipped: 'opted_out' })
  })
})

// Registry routing can return role recipients (an admin) BEFORE the SA's own logins. The email goes to the SA's address only, so the
// signed footer and the opt-out rules must look at the SA's own logins and never at another routed recipient.
describe('sendUnsubmittedNudge — registry audience with a non-SA recipient', () => {
  const tokenUsers = (html: string) => [...html.matchAll(/unsubscribe\?t=([^"&]+)/g)].map((m) => verifyUnsubscribeToken(decodeURIComponent(m[1]))?.userId)
  beforeEach(() => { h.dispatch = { mode: 'registry', recipientIds: ['admin-1', 'u1'] } })

  it('signs the footer for the SA login, never for the admin ahead of it', async () => {
    const { out, inserted } = run({}, ['u1'])
    expect(await out).toMatchObject({ notified: 2, emailed: 1 })
    expect(inserted).toHaveLength(2)
    const users = tokenUsers(String((sent[0] as { html: string }).html))
    expect(users).toHaveLength(2)
    expect(users.every((u) => u === 'u1')).toBe(true)
  })
  it('only the admin routed: the email still goes, with the unsigned preferences footer', async () => {
    h.dispatch = { mode: 'registry', recipientIds: ['admin-1'] }
    const { out } = run({}, ['u1'])
    expect(await out).toMatchObject({ notified: 1, emailed: 1 })
    const html = String((sent[0] as { html: string }).html)
    expect(html).not.toContain('unsubscribe?t=')
    expect(html).toContain('Manage preferences')
  })
  it("the admin's own opt-out or email-off does not stop the SA's email", async () => {
    const a = run({ 'admin-1': { prefs: { [UNSUBMITTED_NUDGE_KIND]: false } } }, ['u1'])
    expect(await a.out).toMatchObject({ notified: 1, emailed: 1 })
    expect(a.inserted.map((r) => (r as { recipient_id: string }).recipient_id)).toEqual(['u1'])
    const b = run({ 'admin-1': { channel_email: false } }, ['u1'])
    expect(await b.out).toMatchObject({ notified: 2, emailed: 1 })
    expect(sent).toHaveLength(2)
  })
  it("the SA's own opt-out still blocks the email while the admin keeps the card", async () => {
    const { out, inserted } = run({ u1: { prefs: { [UNSUBMITTED_NUDGE_KIND]: false } } }, ['u1'])
    expect(await out).toMatchObject({ notified: 1, emailed: 0 })
    expect(inserted.map((r) => (r as { recipient_id: string }).recipient_id)).toEqual(['admin-1'])
    expect(sent).toEqual([])
  })
})
