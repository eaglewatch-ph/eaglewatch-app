// lib/store-shifts/__tests__/dq-notify-sa.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getNotificationMeta, resolveDispatch, sendEmail } = vi.hoisted(() => ({
  getNotificationMeta: vi.fn(), resolveDispatch: vi.fn(), sendEmail: vi.fn(),
}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

import {
  DQ_CONFIRM_POST_KIND, DQ_NOTIFY_DEDUPE_DAYS, collectSaRecipients, dedupeSinceUtc, dqConfirmPostCopy,
  dqConfirmPostEmail, sendDqConfirmPost, type SaRecipient,
} from '../dq-notify-sa'
import { buildSaNote } from '../dq-fix-suggest'

describe('constants + copy', () => {
  it('uses the registry kind and a 7-day window', () => {
    expect(DQ_CONFIRM_POST_KIND).toBe('store_shifts.dq_confirm_post')
    expect(DQ_NOTIFY_DEDUPE_DAYS).toBe(7)
  })
  it('copy: title names the store and the body is exactly the on-screen SA note', () => {
    const c = dqConfirmPostCopy('McDo Blas Oples', 'day')
    expect(c.title).toBe('Please confirm a store post · McDo Blas Oples')
    expect(c.body).toBe(buildSaNote('McDo Blas Oples', 'day'))
  })
  it('email carries the same note and no link', () => {
    const m = dqConfirmPostEmail('Juan', 'McDo X', 'night')
    expect(m.subject).toBe('[Eagle Watch] Please confirm a store post · McDo X')
    expect(m.html).toContain('Hi Juan')
    expect(m.html).toContain(buildSaNote('McDo X', 'night'))
    expect(m.html).not.toContain('href=')
  })
  it('email escapes the SA name and the store name (both come from master data)', () => {
    const m = dqConfirmPostEmail('<script>alert(1)</script> & Co', 'McDo "A&W" <b>', 'day')
    expect(m.html).not.toContain('<script>')
    expect(m.html).not.toContain('<b>')
    expect(m.html).toContain('Hi &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co,')
    expect(m.html).toContain('McDo &quot;A&amp;W&quot; &lt;b&gt;')
    // The subject is plain text (not HTML) — it keeps the raw store name.
    expect(m.subject).toBe('[Eagle Watch] Please confirm a store post · McDo "A&W" <b>')
  })
})

describe('collectSaRecipients', () => {
  it('unions user_id + linked ids per SA, dedupes across SAs, drops nulls', () => {
    const out = collectSaRecipients([
      { id: 'e1', full_name: 'Cruz, Juan', user_id: 'u1', linked_user_ids: ['u2', 'u1', null as unknown as string] },
      { id: 'e2', full_name: 'Reyes, Ana', user_id: 'u2', linked_user_ids: null },
      { id: 'e3', full_name: 'No Login', user_id: null, linked_user_ids: [] },
    ])
    expect(out.recipients).toEqual([
      { userId: 'u1', employeeId: 'e1', name: 'Cruz, Juan' },
      { userId: 'u2', employeeId: 'e1', name: 'Cruz, Juan' },
    ])
    expect(out.withoutLogin).toEqual(['No Login'])
    expect(out.saCount).toBe(3)
  })
  it('ignores permanently-out employees entirely', () => {
    const out = collectSaRecipients([
      { id: 'e1', full_name: 'Gone', user_id: 'u1', linked_user_ids: [], status: 'resigned' },
      { id: 'e2', full_name: 'Here', user_id: 'u2', linked_user_ids: [], status: 'active' },
    ])
    expect(out.recipients.map((r) => r.userId)).toEqual(['u2'])
    expect(out.saCount).toBe(1)
  })
})

describe('dedupeSinceUtc', () => {
  it('window starts at PHT midnight 7 days before today', () => {
    // 2026-09-29 00:00 PHT = 2026-09-28T16:00:00Z
    expect(dedupeSinceUtc('2026-10-06')).toBe('2026-09-28T16:00:00.000Z')
  })
})

// ── sender ────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>
type RpcReply = { data: unknown; error: { message: string } | null }
/** Service-role client stand-in: `rpc` for the atomic send, `from` only for the per-user opt-out
 *  read. Every `notifications` access is recorded so a test can prove none happened. */
function makeSb(opts: { prefs?: Record<string, Record<string, boolean>>; rpc?: RpcReply | ((args: Row) => RpcReply); prefsError?: boolean } = {}) {
  const rpcCalls: { fn: string; args: Row }[] = []
  const tablesTouched: string[] = []
  function from(table: string) {
    tablesTouched.push(table)
    let userId: unknown
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => { if (k === 'user_id') userId = v; return q },
      maybeSingle: () => Promise.resolve(opts.prefsError
        ? { data: null, error: { message: 'prefs boom' } }
        : { data: opts.prefs?.[userId as string] ? { prefs: opts.prefs[userId as string] } : null, error: null }),
      insert: () => { throw new Error('direct insert is forbidden: use send_dq_confirm_post') },
    }
    return q
  }
  const rpc = (fn: string, args: Row) => {
    rpcCalls.push({ fn, args })
    const reply = typeof opts.rpc === 'function' ? opts.rpc(args)
      : opts.rpc ?? { data: { status: 'sent', inserted: (args.p_rows as Row[]).length, recipient_ids: (args.p_rows as Row[]).map((r) => r.recipient_id) }, error: null }
    return Promise.resolve(reply)
  }
  return { sb: { from, rpc }, rpcCalls, tablesTouched }
}

const R: SaRecipient[] = [
  { userId: 'u1', employeeId: 'e1', name: 'Cruz, Juan' },
  { userId: 'u2', employeeId: 'e1', name: 'Cruz, Juan' },
  { userId: 'u3', employeeId: 'e2', name: 'Reyes, Ana' },
]
const input = { detId: 'd1', store: 'McDo Blas Oples', shift: 'day' as const, sentBy: 'admin-1', today: '2026-10-06', recipients: R }
const OFF = { 'store_shifts.dq_confirm_post': false }

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.EMAIL_NOTIFICATIONS_ENABLED
  getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
  resolveDispatch.mockImplementation(async (_s: string, _k: string, ctx: { subjectGuardUserIds: string[] }) =>
    ({ mode: 'registry', recipientIds: ctx.subjectGuardUserIds, channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }))
  sendEmail.mockResolvedValue({ ok: true })
})

describe('sendDqConfirmPost', () => {
  it('sends ONE atomic RPC call: one row per login, right payload, claim window from the PHT day', async () => {
    const db = makeSb()
    const res = await sendDqConfirmPost(db.sb, input)
    expect(res).toMatchObject({ notified: 3, emailed: 0, failed: 0, skipped: null, notifiedNames: ['Cruz, Juan', 'Reyes, Ana'] })
    expect(resolveDispatch).toHaveBeenCalledWith('personal', 'store_shifts.dq_confirm_post', { subjectGuardUserIds: ['u1', 'u2', 'u3'] }, 'store-shifts')
    expect(db.rpcCalls).toHaveLength(1)
    expect(db.rpcCalls[0].fn).toBe('send_dq_confirm_post')
    expect(db.rpcCalls[0].args).toEqual({
      p_det: 'd1', p_shift: 'day', p_since: dedupeSinceUtc('2026-10-06'), p_by: 'admin-1',
      p_rows: ['u1', 'u2', 'u3'].map((uid, i) => ({
        recipient_id: uid, related_guard_id: i < 2 ? 'e1' : 'e2',
        payload: {
          store: 'McDo Blas Oples', note: buildSaNote('McDo Blas Oples', 'day'),
          title: 'Please confirm a store post · McDo Blas Oples', source: 'admin', sent_by: 'admin-1',
        },
      })),
    })
  })

  it('never reads or inserts into notifications directly (the claim lives in the RPC)', async () => {
    const db = makeSb()
    await sendDqConfirmPost(db.sb, input)
    expect(db.tablesTouched).not.toContain('notifications')
    expect(new Set(db.tablesTouched)).toEqual(new Set(['user_notification_preferences']))
  })

  it('already_sent from the RPC → skipped with the earlier send time, no email', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    const loadEmails = vi.fn(async () => ({ e1: 'juan@x.ph', e2: 'ana@x.ph' }))
    const db = makeSb({ rpc: { data: { status: 'already_sent', sent_at: '2026-10-03T02:00:00Z' }, error: null } })
    const res = await sendDqConfirmPost(db.sb, { ...input, loadEmails })
    expect(res).toMatchObject({ notified: 0, skipped: 'already_sent', sentAt: '2026-10-03T02:00:00Z' })
    expect(loadEmails).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('honours the per-user opt-out: opted-out logins are not sent to the RPC', async () => {
    const db = makeSb({ prefs: { u2: OFF } })
    const res = await sendDqConfirmPost(db.sb, input)
    expect(res.notified).toBe(2)
    expect((db.rpcCalls[0].args.p_rows as Row[]).map((r) => r.recipient_id)).toEqual(['u1', 'u3'])
  })

  it('everyone opted out → skipped opted_out and the RPC is NOT called (no claim burned)', async () => {
    const db = makeSb({ prefs: { u1: OFF, u2: OFF, u3: OFF } })
    const res = await sendDqConfirmPost(db.sb, input)
    expect(res).toMatchObject({ notified: 0, skipped: 'opted_out' })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('a failed opt-out read is a failure, never a send (an opt-out could be hidden)', async () => {
    const db = makeSb({ prefsError: true })
    expect(await sendDqConfirmPost(db.sb, input)).toMatchObject({ notified: 0, skipped: 'failed' })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('RPC error → skipped failed, nothing counted as sent', async () => {
    const db = makeSb({ rpc: { data: null, error: { message: 'rpc boom' } } })
    expect(await sendDqConfirmPost(db.sb, input)).toMatchObject({ notified: 0, emailed: 0, skipped: 'failed', failed: 3 })
  })

  it('an unrecognised RPC reply (no error, no status) is a failure, not a send', async () => {
    expect(await sendDqConfirmPost(makeSb({ rpc: { data: null, error: null } }).sb, input)).toMatchObject({ notified: 0, skipped: 'failed' })
    expect(await sendDqConfirmPost(makeSb({ rpc: { data: { status: 'weird' }, error: null } }).sb, input)).toMatchObject({ notified: 0, skipped: 'failed' })
  })

  it('sent: notified is the RPC count and names follow the returned recipient ids in order', async () => {
    const db = makeSb({ rpc: { data: { status: 'sent', inserted: 2, recipient_ids: ['u3', 'u1'] }, error: null } })
    const res = await sendDqConfirmPost(db.sb, input)
    expect(res).toMatchObject({ notified: 2, skipped: null, failed: 0, notifiedNames: ['Reyes, Ana', 'Cruz, Juan'] })
  })

  it('registry disabled / dispatch skip → registry_disabled, no RPC', async () => {
    getNotificationMeta.mockResolvedValue({ enabled: false, channels: ['in_app'] })
    const db = makeSb()
    expect(await sendDqConfirmPost(db.sb, input)).toMatchObject({ skipped: 'registry_disabled' })
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    resolveDispatch.mockResolvedValue({ mode: 'skip' })
    expect(await sendDqConfirmPost(db.sb, input)).toMatchObject({ skipped: 'registry_disabled' })
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('legacy dispatch mode falls back to the SA logins we resolved', async () => {
    resolveDispatch.mockResolvedValue({ mode: 'legacy', channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null })
    const db = makeSb()
    const res = await sendDqConfirmPost(db.sb, input)
    expect(res.notified).toBe(3)
  })

  describe('email', () => {
    const loadEmails = vi.fn(async () => ({ e1: 'juan@x.ph', e2: null as string | null }))
    beforeEach(() => loadEmails.mockClear())

    it('in-app only by default: no email lookup, no send', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      const res = await sendDqConfirmPost(makeSb().sb, { ...input, loadEmails })
      expect(res.emailed).toBe(0)
      expect(loadEmails).not.toHaveBeenCalled()
      expect(sendEmail).not.toHaveBeenCalled()
    })

    it('registry email channel but env flag off → no email', async () => {
      getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
      const res = await sendDqConfirmPost(makeSb().sb, { ...input, loadEmails })
      expect(res.emailed).toBe(0)
      expect(sendEmail).not.toHaveBeenCalled()
    })

    it('email channel + env on → one email per SA that got an in-app card and has an address', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
      const res = await sendDqConfirmPost(makeSb().sb, { ...input, loadEmails })
      expect(loadEmails).toHaveBeenCalledWith(['e1', 'e2'])
      expect(sendEmail).toHaveBeenCalledTimes(1) // e1 once (two logins), e2 has no address
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'juan@x.ph',
        log: expect.objectContaining({ source: 'personal', kind: 'store_shifts.dq_confirm_post', resourceType: 'detachments', resourceId: 'd1' }),
      }))
      expect(res.emailed).toBe(1)
    })

    it('an SA whose logins all opted out gets no email', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
      const both = vi.fn(async () => ({ e1: 'juan@x.ph', e2: 'ana@x.ph' }))
      const res = await sendDqConfirmPost(makeSb({ prefs: { u1: OFF, u2: OFF } }).sb, { ...input, loadEmails: both })
      expect(res.notified).toBe(1)
      expect(both).toHaveBeenCalledWith(['e2'])
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.ph' }))
    })

    it('emails go only to the recipient ids the RPC returned', async () => {
      process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
      getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
      const both = vi.fn(async () => ({ e1: 'juan@x.ph', e2: 'ana@x.ph' }))
      const db = makeSb({ rpc: { data: { status: 'sent', inserted: 1, recipient_ids: ['u3'] }, error: null } })
      await sendDqConfirmPost(db.sb, { ...input, loadEmails: both })
      expect(both).toHaveBeenCalledWith(['e2'])
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@x.ph' }))
    })
  })
})
