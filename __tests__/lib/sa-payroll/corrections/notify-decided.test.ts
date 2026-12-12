// The SA half of notify.ts: what the SA is told when a reviewer decides their correction request.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { metaOrDefault } from '@/lib/notifications/registry-types'
import { OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'
import { verifyUnsubscribeToken } from '@/lib/notifications/unsubscribe-tokens'

const h = vi.hoisted(() => ({
  meta: null as null | Record<string, unknown>,
  dispatch: null as null | unknown,   // null = the real resolveDispatch (legacy path for an unrouted kind)
  email: null as null | string,
  sent: [] as Record<string, unknown>[],
  sendOk: true,
  piiThrows: false,
}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => h.meta }))
vi.mock('@/lib/notifications/dispatch', async (orig) => {
  const real = await orig<typeof import('@/lib/notifications/dispatch')>()
  return { ...real, resolveDispatch: (...a: Parameters<typeof real.resolveDispatch>) => (h.dispatch ? Promise.resolve(h.dispatch) : real.resolveDispatch(...a)) }
})
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => { if (h.piiThrows) throw new Error('pii down'); return h.email ? { email: h.email } : null }  }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async (a: Record<string, unknown>) => { h.sent.push(a); return { ok: h.sendOk } } }))

import {
  CORRECTION_DECIDED_KIND, correctionDecidedCopy, correctionDecidedPayload, notifySaOfDecision,
} from '@/lib/sa-payroll/corrections/notify'

const KIND: NotificationKind = 'sa_payroll.correction_decided'
// 2026-05-05T20:00Z is 2026-05-06 04:00 in Manila: pins the PHT formatting
const TARGET_AT = '2026-05-05T20:00:00.000Z'
const BASE = { saId: 'sa-1', correctionId: 'c-1', soundoffId: 'so-1', kind: 'add_end' as const, targetAt: TARGET_AT, proposedAt: '2026-05-05T22:00:00.000Z' }
const ENABLED_IN_APP = { ...metaOrDefault(null, 'personal', KIND), label: 'x', route_via_registry: false }

type Db = { empLost?: true; prefLost?: true; emp: Record<string, unknown> | null; prefs: Record<string, Record<string, boolean>>; chan?: Record<string, boolean>; periods?: Record<string, unknown>[]; inserts: Record<string, unknown>[]; insertError: unknown }
function fakeAdmin(db: Db) {
  return {
    from(table: string) {
      let id: string | null = null
      const b: Record<string, unknown> = {
        select: () => b,
        order: () => b,
        range: async () => ({ data: db.periods ?? [], error: null, status: 200 }),
        eq: (_c: string, v: string) => { id = v; return b },
        maybeSingle: async () => {
          if (table === 'employees') return db.empLost ? { data: null, error: null, status: 0 } : { data: db.emp, error: null }
          if (table === 'user_notification_preferences') return db.prefLost ? { data: null, error: null, status: 0 } : { data: id && (db.prefs[id] || db.chan?.[id] !== undefined) ? { prefs: db.prefs[id] ?? {}, channel_email: db.chan?.[id] } : null, error: null }
          return { data: null, error: null }
        },
        insert: async (row: Record<string, unknown>) => { if (!db.insertError) db.inserts.push(row); return { error: db.insertError } },
      }
      return b
    },
  } as never
}
const mkDb = (over: Partial<Db> = {}): Db => ({ emp: { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: [] }, prefs: {}, inserts: [], insertError: null, ...over })

beforeEach(() => {
  h.meta = { ...ENABLED_IN_APP }; h.dispatch = null; h.email = null; h.sent = []; h.sendOk = true; h.piiThrows = false
  delete process.env.EMAIL_NOTIFICATIONS_ENABLED
})
afterEach(() => { delete process.env.EMAIL_NOTIFICATIONS_ENABLED })

describe('correctionDecidedCopy', () => {
  it('approved: title, names the fix and the day in PHT, says the payroll now counts it', () => {
    const c = correctionDecidedCopy({ ...BASE, decision: 'approved', note: null })
    expect(c.title).toBe('Correction approved')
    expect(c.body).toContain('missing End of Duty')
    expect(c.body).toContain('May 6, 2026')   // PHT day, not the UTC day (May 5)
    expect(c.body).not.toContain('May 5')
    expect(c.body).toContain('Your payroll now counts it.')
  })
  it('approved WITH a different time: names the new time and the SA ask in Manila 24h, once; the note still follows', () => {
    const c = correctionDecidedCopy({ ...BASE, decision: 'approved', note: 'Gate log says 06:30', reviewerProposedAt: '2026-05-05T22:30:00.000Z' })
    expect(c.body).toContain('was approved. Approved with change: 06:30 (you asked 06:00). Your payroll now counts it.')
    expect(c.body).toContain("Reviewer's note: Gate log says 06:30")
  })
  it('approved with the SAME instant, null, or a rejected decision: the copy is exactly today\'s', () => {
    const today = correctionDecidedCopy({ ...BASE, decision: 'approved', note: null })
    expect(correctionDecidedCopy({ ...BASE, decision: 'approved', note: null, reviewerProposedAt: null })).toEqual(today)
    expect(correctionDecidedCopy({ ...BASE, decision: 'approved', note: null, reviewerProposedAt: '2026-05-05T22:00:00+00:00' })).toEqual(today)
    expect(correctionDecidedCopy({ ...BASE, decision: 'rejected', note: 'No', reviewerProposedAt: '2026-05-05T22:30:00.000Z' }).body).not.toContain('Approved with change')
  })
  it('rejected: title, the reviewer note VERBATIM, and "contact your reviewer"', () => {
    const c = correctionDecidedCopy({ ...BASE, decision: 'rejected', note: 'No gate log for that night — see me.' })
    expect(c.title).toBe('Correction not approved')
    expect(c.body).toContain('No gate log for that night — see me.')
    expect(c.body).toContain('contact your reviewer')
    expect(c.body).not.toContain('payroll now counts')
  })
  it('names every fix in its own words', () => {
    const body = (kind: string) => correctionDecidedCopy({ ...BASE, kind: kind as never, decision: 'approved', note: null }).body
    expect(body('add_start')).toContain('missing Start of Duty')
    expect(body('correct_time')).toContain('time correction')
    expect(body('mark_day_off')).toContain('day-off')
    expect(body('trash')).toContain('removal')
  })
})

describe('correctionDecidedPayload', () => {
  it('carries correction_id, soundoff_id, decision, kind, title, body, note, period_id', () => {
    const p = correctionDecidedPayload({ ...BASE, decision: 'rejected', note: ' Not enough detail ', periodId: 'p-9' })
    const copy = correctionDecidedCopy({ ...BASE, decision: 'rejected', note: ' Not enough detail ' })
    expect(p).toEqual({
      correction_id: 'c-1', soundoff_id: 'so-1', decision: 'rejected', kind: 'add_end', title: copy.title, body: copy.body, note: 'Not enough detail', period_id: 'p-9',
    })
  })
  it('a blank note is null', () => {
    expect(correctionDecidedPayload({ ...BASE, decision: 'approved', note: '   ', periodId: null })).toMatchObject({ note: null, period_id: null })
  })
})

describe('notifySaOfDecision', () => {
  const send = (db: Db, over: Record<string, unknown> = {}) => notifySaOfDecision(fakeAdmin(db), { ...BASE, decision: 'approved', note: null, ...over } as never)

  it('registry disabled -> skipped registry_disabled and zero inserts', async () => {
    h.meta = { ...ENABLED_IN_APP, enabled: false }
    h.dispatch = { mode: 'legacy' }   // the meta check must hold on its own, not only through resolveDispatch's gate
    const db = mkDb()
    expect(await send(db)).toEqual({ notified: 0, emailed: 0, skipped: 'registry_disabled' })
    expect(db.inserts).toEqual([])
  })
  it('dispatch skip -> registry_disabled', async () => {
    h.dispatch = { mode: 'skip' }
    const db = mkDb()
    expect(await send(db)).toEqual({ notified: 0, emailed: 0, skipped: 'registry_disabled' })
    expect(db.inserts).toEqual([])
  })
  it('no SA logins -> no_account', async () => {
    const db = mkDb({ emp: { full_name: 'Sa Rosa', user_id: null, linked_user_ids: [] } })
    expect(await send(db)).toEqual({ notified: 0, emailed: 0, skipped: 'no_account' })
  })
  it('a missing employee row -> no_account', async () => {
    expect(await send(mkDb({ emp: null }))).toMatchObject({ skipped: 'no_account' })
  })
  it('inserts one notifications row per login with kind, related_guard_id = the SA, and the payload', async () => {
    const db = mkDb()
    expect(await send(db)).toEqual({ notified: 1, emailed: 0, skipped: null })
    expect(db.inserts).toEqual([{
      recipient_id: 'u-1', kind: KIND, related_guard_id: 'sa-1',
      payload: correctionDecidedPayload({ ...BASE, decision: 'approved', note: null, periodId: null }),
    }])
  })
  it('linked logins (primary + alias) each get a row; duplicates collapse', async () => {
    const db = mkDb({ emp: { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2', 'u-1'] } })
    expect((await send(db)).notified).toBe(2)
    expect(db.inserts.map((r) => r.recipient_id)).toEqual(['u-1', 'u-2'])
  })
  it('a user who turned the kind off is skipped; all off -> opted_out', async () => {
    const db = mkDb({ emp: { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2'] }, prefs: { 'u-1': { [KIND]: false } } })
    expect(await send(db)).toEqual({ notified: 1, emailed: 0, skipped: null })
    expect(db.inserts.map((r) => r.recipient_id)).toEqual(['u-2'])
    const all = mkDb({ prefs: { 'u-1': { [KIND]: false } } })
    expect(await send(all)).toEqual({ notified: 0, emailed: 0, skipped: 'opted_out' })
    expect(all.inserts).toEqual([])
  })
  it('a registry-routed audience replaces the SA logins', async () => {
    h.dispatch = { mode: 'registry', recipientIds: ['u-9'] }
    const db = mkDb()
    await send(db)
    expect(db.inserts.map((r) => r.recipient_id)).toEqual(['u-9'])
  })
  it('a LOST employee read (status 0, no error) throws — the notice is not silently skipped as "no_account"', async () => {
    const db = mkDb({ empLost: true })
    await expect(send(db)).rejects.toBeTruthy()
    expect(db.inserts).toEqual([])
  })
  it('a LOST opt-out read throws — the SA is not notified as if they had not opted out', async () => {
    const db = mkDb({ prefLost: true })
    await expect(send(db)).rejects.toBeTruthy()
    expect(db.inserts).toEqual([])
  })
  it('a failed insert throws (the caller decides; the decision is already committed)', async () => {
    await expect(send(mkDb({ insertError: { code: 'XX000' } }))).rejects.toBeTruthy()
  })

  it('the DEFAULT meta (registry row missing -> metaOrDefault: enabled, in-app only, legacy routing) still inserts the in-app rows and sends NO email', async () => {
    h.meta = metaOrDefault(null, 'personal', KIND) as never
    h.email = 'sa@example.test'
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    const db = mkDb({ emp: { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2'] } })
    expect(await send(db)).toEqual({ notified: 2, emailed: 0, skipped: null })
    expect(db.inserts).toHaveLength(2)
    expect(h.sent).toEqual([])
  })

  it('the card deep-links the period the fix belongs to (period_id), not the current one', async () => {
    const db = mkDb({ periods: [
      { id: 'p-may2', period_code: '0526', start_date: '2026-05-01', end_date: '2026-05-15', payroll_batches: { batch_number: 1 } },
      { id: 'p-apr2', period_code: '0426', start_date: '2026-04-16', end_date: '2026-04-30', payroll_batches: { batch_number: 1 } },
    ] })
    await send(db)   // TARGET_AT is 2026-05-06 PHT
    expect((db.inserts[0].payload as { period_id: string }).period_id).toBe('p-may2')
  })
  it('an unreadable period list still sends the card, with period_id null', async () => {
    const db = mkDb()
    expect(await send(db)).toMatchObject({ notified: 1 })
    expect((db.inserts[0].payload as { period_id: unknown }).period_id).toBeNull()
  })

  describe('email leg', () => {
    beforeEach(() => { h.meta = { ...ENABLED_IN_APP, channels: ['in_app', 'email'] }; h.email = 'sa@example.test' })
    it('sent only when the channel is open AND the env flag is on AND an address exists', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      expect(await send(mkDb())).toEqual({ notified: 1, emailed: 1, skipped: null })
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]).toMatchObject({ to: 'sa@example.test', subject: '[Eagle Watch] Correction approved' })
      expect(h.sent[0].log).toEqual({ source: 'personal', kind: KIND, resourceType: 'sa_soundoff_corrections', resourceId: 'c-1' })
    })
    it('a throwing PII lookup keeps the in-app result: notified stays 1, emailed 0, no throw', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      h.piiThrows = true
      const db = mkDb()
      expect(await send(db)).toEqual({ notified: 1, emailed: 0, skipped: null })
      expect(db.inserts).toHaveLength(1)
    })
    it('not sent when the SA saved channel_email=false (the in-app row still goes)', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      expect(await send(mkDb({ chan: { 'u-1': false } }))).toEqual({ notified: 1, emailed: 0, skipped: null })
      expect(h.sent).toEqual([])
    })
    it('a linked login with channel_email=false blocks the one email too; channel_email=true / unset sends', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      const emp = { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2'] }
      expect((await send(mkDb({ emp, chan: { 'u-2': false } }))).emailed).toBe(0)
      expect((await send(mkDb({ emp, chan: { 'u-1': true } }))).emailed).toBe(1)
    })
    it('a login that opted out of the kind blocks the one email (single address); the other login still gets its in-app row', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      const emp = { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2'] }
      const db = mkDb({ emp, prefs: { 'u-1': { [KIND]: false } } })
      expect(await send(db)).toEqual({ notified: 1, emailed: 0, skipped: null })
      expect(db.inserts.map((r) => r.recipient_id)).toEqual(['u-2'])
      expect(h.sent).toEqual([])
    })
    it('appends the one-click footer, signed for the first login that got the in-app row', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      const emp = { full_name: 'Sa Rosa', user_id: 'u-1', linked_user_ids: ['u-2'] }
      await send(mkDb({ emp }))
      const html = String(h.sent[0].html)
      expect(html).toContain('Unsubscribe from this kind')
      const token = /unsubscribe\?t=([^"&]+)/.exec(html)?.[1]
      expect(verifyUnsubscribeToken(decodeURIComponent(token ?? ''))).toMatchObject({ userId: 'u-1', kind: KIND })
    })
    describe('registry audience with a non-SA recipient (admin routed ahead of the SA)', () => {
      const tokenUsers = (html: string) => [...html.matchAll(/unsubscribe\?t=([^"&]+)/g)].map((m) => verifyUnsubscribeToken(decodeURIComponent(m[1]))?.userId)
      beforeEach(() => { process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'; h.dispatch = { mode: 'registry', recipientIds: ['admin-1', 'u-1'] } })

      it('signs the footer for the SA login, never for the admin ahead of it', async () => {
        const db = mkDb()
        expect(await send(db)).toEqual({ notified: 2, emailed: 1, skipped: null })
        expect(db.inserts.map((r) => r.recipient_id)).toEqual(['admin-1', 'u-1'])
        const users = tokenUsers(String(h.sent[0].html))
        expect(users).toHaveLength(2)
        expect(users.every((u) => u === 'u-1')).toBe(true)
      })
      it('only the admin routed: the email still goes, with the unsigned preferences footer', async () => {
        h.dispatch = { mode: 'registry', recipientIds: ['admin-1'] }
        expect(await send(mkDb())).toEqual({ notified: 1, emailed: 1, skipped: null })
        const html = String(h.sent[0].html)
        expect(html).not.toContain('unsubscribe?t=')
        expect(html).toContain('Manage preferences')
      })
      it("the admin's own kind opt-out or email-off does not stop the SA's email", async () => {
        const a = mkDb({ prefs: { 'admin-1': { [KIND]: false } } })
        expect(await send(a)).toEqual({ notified: 1, emailed: 1, skipped: null })
        expect(a.inserts.map((r) => r.recipient_id)).toEqual(['u-1'])
        expect(await send(mkDb({ chan: { 'admin-1': false } }))).toEqual({ notified: 2, emailed: 1, skipped: null })
      })
      it("the SA's own opt-out still blocks the email while the admin keeps the row", async () => {
        const db = mkDb({ prefs: { 'u-1': { [KIND]: false } } })
        expect(await send(db)).toEqual({ notified: 1, emailed: 0, skipped: null })
        expect(db.inserts.map((r) => r.recipient_id)).toEqual(['admin-1'])
        expect(h.sent).toEqual([])
      })
    })
    it('not sent when the env flag is off', async () => {
      expect((await send(mkDb())).emailed).toBe(0)
      expect(h.sent).toEqual([])
    })
    it('not sent when the registry row has no email channel', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      h.meta = { ...ENABLED_IN_APP, channels: ['in_app'] }
      expect((await send(mkDb())).emailed).toBe(0)
      expect(h.sent).toEqual([])
    })
    it('not sent when the SA has no address on file (the in-app row still goes)', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      h.email = null
      expect(await send(mkDb())).toEqual({ notified: 1, emailed: 0, skipped: null })
    })
    it('a failed send is emailed 0, not an error', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      h.sendOk = false
      expect(await send(mkDb())).toEqual({ notified: 1, emailed: 0, skipped: null })
    })
    it('S-9: the html escapes the reviewer note and the SA name; the in-app payload keeps the note verbatim', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      const db = mkDb({ emp: { full_name: '<i>Sa</i> & "Rosa"', user_id: 'u-1', linked_user_ids: [] } })
      await send(db, { decision: 'rejected', note: '<b>x</b>&"' })
      const html = String(h.sent[0].html)
      expect(html).toContain('&lt;b&gt;x&lt;/b&gt;&amp;&quot;')
      expect(html).not.toContain('<b>x</b>')
      expect(html).toContain('Hi &lt;i&gt;Sa&lt;/i&gt; &amp; &quot;Rosa&quot;,')
      expect(html).not.toContain('<i>Sa</i>')
      expect((db.inserts[0].payload as { note: string }).note).toBe('<b>x</b>&"')
    })
  })
})

describe('registry kinds stay out of the guard-request kind lists', () => {
  it('lib/guard-requests/types.ts keeps the admin-only correction_requested out; correction_decided is a deliberate, opt-out-able personal kind', () => {
    const src = readFileSync(join(process.cwd(), 'lib/guard-requests/types.ts'), 'utf8')
    expect(src).not.toContain('sa_payroll.correction_requested')
    expect(OPTIONAL_NOTIFICATIONS.has(KIND)).toBe(true)
  })
  it('the exported kind constant matches the registry key', () => { expect(CORRECTION_DECIDED_KIND).toBe(KIND) })
})
