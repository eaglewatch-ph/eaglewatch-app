// lib/store-shifts/__tests__/dq-notify-sa-digest.test.ts
//
// sendDqConfirmPostDigest: the bulk "Ask SAs" sender. Grouping pairs by recipient login, the RPC call shape, the per-pair
// outcome mapping (which askSaBuckets folds into the summary), opt-outs, audience, and the per-SA digest email. The RPC
// itself (claims, belts, races) is proven in the SQL arm + pgTAP; here `rpc` is a stand-in that mimics its contract.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getNotificationMeta, resolveDispatch, sendEmail } = vi.hoisted(() => ({
  getNotificationMeta: vi.fn(), resolveDispatch: vi.fn(), sendEmail: vi.fn(),
}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

import { dedupeSinceUtc, sendDqConfirmPostDigest, type DigestPairInput, type SaRecipient } from '../dq-notify-sa'

type Row = Record<string, unknown>
type RpcArgs = { p_pairs: { detachment_id: string; shift: string; store: string }[]; p_since: string; p_by: string; p_rows: { recipient_id: string; related_guard_id: string | null; payload: Row; pairs: number[] }[] }

/** Stand-in for send_dq_confirm_post_digest: claims every pair not in `already`, one card per row with >= 1 claimed pair. */
function fakeRpc(args: RpcArgs, already: Set<string> = new Set(), stale: Set<string> = new Set()) {
  const keyAt = (i: number) => `${args.p_pairs[i].detachment_id}:${args.p_pairs[i].shift}`
  // like the real RPC: rows whose login is stale are dropped first; a pair with no valid row is not claimed
  const rows = args.p_rows.filter((r) => !stale.has(r.recipient_id))
  const status = args.p_pairs.map((_, i) => (!rows.some((r) => r.pairs.includes(i)) ? 'no_recipient' : already.has(keyAt(i)) ? 'already_sent' : 'sent'))
  const recipients = rows
    .map((r) => ({ recipient_id: r.recipient_id, stores: r.pairs.filter((i) => status[i] === 'sent').map((i) => ({ detachment_id: args.p_pairs[i].detachment_id.toLowerCase(), shift: args.p_pairs[i].shift })) }))
    .filter((r) => r.stores.length > 0)
  return {
    // the real RPC echoes ids lowercased
    pairs: args.p_pairs.map((p, i) => ({ detachment_id: p.detachment_id.toLowerCase(), shift: p.shift, status: status[i], sent_at: status[i] === 'sent' ? '2026-10-06T01:00:00Z' : '2026-10-03T02:00:00Z' })),
    recipients,
  }
}

function makeSb(opts: { prefs?: Record<string, Record<string, boolean>>; prefsError?: boolean; already?: string[]; stale?: string[]; rpc?: { data: unknown; error: { message: string } | null } | ((a: RpcArgs) => { data: unknown; error: { message: string } | null }) } = {}) {
  const rpcCalls: { fn: string; args: RpcArgs }[] = []
  const prefReads: string[][] = []
  const tablesTouched: string[] = []
  function from(table: string) {
    tablesTouched.push(table)
    const q: Record<string, unknown> = {
      select: () => q,
      in: (_k: string, ids: string[]) => {
        prefReads.push(ids)
        if (opts.prefsError) return Promise.resolve({ data: null, error: { message: 'prefs boom' } })
        return Promise.resolve({ data: ids.filter((id) => opts.prefs?.[id]).map((id) => ({ user_id: id, prefs: opts.prefs![id] })), error: null })
      },
      insert: () => { throw new Error('direct insert is forbidden: use send_dq_confirm_post_digest') },
    }
    return q
  }
  const rpc = (fn: string, args: RpcArgs) => {
    rpcCalls.push({ fn, args })
    if (typeof opts.rpc === 'function') return Promise.resolve(opts.rpc(args))
    return Promise.resolve(opts.rpc ?? { data: fakeRpc(args, new Set(opts.already ?? []), new Set(opts.stale ?? [])), error: null })
  }
  return { sb: { from, rpc }, rpcCalls, prefReads, tablesTouched }
}

const SA1a: SaRecipient = { userId: 'u1', employeeId: 'e1', name: 'Cruz, Juan' }
const SA1b: SaRecipient = { userId: 'u1b', employeeId: 'e1', name: 'Cruz, Juan' } // a second login of the same SA
const SA2: SaRecipient = { userId: 'u2', employeeId: 'e2', name: 'Reyes, Ana' }
const pair = (detId: string, store: string, shift: 'day' | 'night', recipients: SaRecipient[]): DigestPairInput => ({ detId, store, shift, recipients })
// Alpha (day+night) and Beta are Cruz's stores, Gamma is Reyes's, Delta is shared by both
const PAIRS = [
  pair('dB', 'Beta', 'day', [SA1a, SA1b]),
  pair('dA', 'Alpha', 'night', [SA1a, SA1b]),
  pair('dA', 'Alpha', 'day', [SA1a, SA1b]),
  pair('dG', 'Gamma', 'day', [SA2]),
  pair('dD', 'Delta', 'day', [SA1a, SA2]),
]
const input = { sentBy: 'admin-1', today: '2026-10-06', pairs: PAIRS }
const OFF = { 'store_shifts.dq_confirm_post': false }

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.EMAIL_NOTIFICATIONS_ENABLED
  getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
  resolveDispatch.mockImplementation(async (_s: string, _k: string, ctx: { subjectGuardUserIds: string[] }) =>
    ({ mode: 'registry', recipientIds: ctx.subjectGuardUserIds, channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }))
  sendEmail.mockResolvedValue({ ok: true })
})

describe('sendDqConfirmPostDigest: grouping + RPC call', () => {
  it('makes ONE RPC call: pairs in display order, one row per distinct LOGIN listing its pairs', async () => {
    const db = makeSb()
    const res = await sendDqConfirmPostDigest(db.sb, input)
    expect(db.rpcCalls).toHaveLength(1)
    const { fn, args } = db.rpcCalls[0]
    expect(fn).toBe('send_dq_confirm_post_digest')
    expect(args.p_since).toBe(dedupeSinceUtc('2026-10-06'))
    expect(args.p_by).toBe('admin-1')
    // store name, then day before night: Alpha day, Alpha night, Beta, Delta, Gamma
    expect(args.p_pairs).toEqual([
      { detachment_id: 'dA', shift: 'day', store: 'Alpha' }, { detachment_id: 'dA', shift: 'night', store: 'Alpha' },
      { detachment_id: 'dB', shift: 'day', store: 'Beta' }, { detachment_id: 'dD', shift: 'day', store: 'Delta' },
      { detachment_id: 'dG', shift: 'day', store: 'Gamma' },
    ])
    expect(args.p_rows).toEqual([
      { recipient_id: 'u1', related_guard_id: 'e1', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [0, 1, 2, 3] },
      { recipient_id: 'u1b', related_guard_id: 'e1', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [0, 1, 2] },
      { recipient_id: 'u2', related_guard_id: 'e2', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [3, 4] },
    ])
    // outcomes come back in the CALLER's order
    expect(res.pairs.map((p) => `${p.detId}:${p.shift}:${p.status}`)).toEqual(
      ['dB:day:sent', 'dA:night:sent', 'dA:day:sent', 'dG:day:sent', 'dD:day:sent'])
  })

  it('a sent pair reports who got a card for it (names, distinct) and how many cards', async () => {
    const res = await sendDqConfirmPostDigest(makeSb().sb, input)
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dA:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 2, emailed: 0 })
    expect(byKey['dD:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan', 'Reyes, Ana'], notified: 2 })
    expect(byKey['dG:day']).toMatchObject({ status: 'sent', notifiedNames: ['Reyes, Ana'], notified: 1 })
  })

  it('never touches notifications directly; only the opt-out read + the RPC', async () => {
    const db = makeSb()
    await sendDqConfirmPostDigest(db.sb, input)
    expect(new Set(db.tablesTouched)).toEqual(new Set(['user_notification_preferences']))
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['send_dq_confirm_post_digest'])
  })

  it('reads every login\'s opt-out in as few calls as possible (chunks of 50)', async () => {
    const many = Array.from({ length: 120 }, (_, i) => pair(`d${i}`, `S${String(i).padStart(3, '0')}`, 'day', [{ userId: `u${i}`, employeeId: `e${i}`, name: `SA ${i}` }]))
    const db = makeSb()
    await sendDqConfirmPostDigest(db.sb, { ...input, pairs: many })
    expect(db.prefReads.map((c) => c.length).sort((a, b) => b - a)).toEqual([50, 50, 20])
    expect((db.rpcCalls[0].args.p_rows)).toHaveLength(120)
  })

  it('no pairs -> nothing happens', async () => {
    const db = makeSb()
    expect(await sendDqConfirmPostDigest(db.sb, { ...input, pairs: [] })).toEqual({ pairs: [] })
    expect(getNotificationMeta).not.toHaveBeenCalled()
    expect(db.rpcCalls).toHaveLength(0)
  })
})

describe('sendDqConfirmPostDigest: per-pair outcomes (what the summary buckets are built from)', () => {
  it('already_sent pairs are skipped with the earlier send time; the rest are sent; a login with only claimed-away pairs gets no card', async () => {
    const db = makeSb({ already: ['dG:day', 'dA:day', 'dA:night'] })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dG:day']).toEqual({ detId: 'dG', shift: 'day', status: 'skipped', skipped: 'already_sent', sentAt: '2026-10-03T02:00:00Z' })
    expect(byKey['dA:day']).toMatchObject({ status: 'skipped', skipped: 'already_sent' })
    expect(byKey['dB:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 2 })
    expect(byKey['dD:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan', 'Reyes, Ana'] })
  })

  it('opted-out logins drop out of their rows; a pair whose logins ALL opted out is skipped opted_out and is not even sent to the RPC', async () => {
    const db = makeSb({ prefs: { u2: OFF, u1b: OFF } })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    const sent = db.rpcCalls[0].args
    expect(sent.p_rows.map((r) => r.recipient_id)).toEqual(['u1'])
    // Gamma is only Reyes's (u2, opted out): never claimed. Delta still reaches Cruz.
    expect(sent.p_pairs.map((p) => p.store)).toEqual(['Alpha', 'Alpha', 'Beta', 'Delta'])
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dG:day']).toEqual({ detId: 'dG', shift: 'day', status: 'skipped', skipped: 'opted_out' })
    expect(byKey['dD:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 1 })
  })

  it('everyone opted out -> every pair opted_out and the RPC is NOT called (no claim burned)', async () => {
    const db = makeSb({ prefs: { u1: OFF, u1b: OFF, u2: OFF } })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    expect(res.pairs.every((p) => p.status === 'skipped' && p.skipped === 'opted_out')).toBe(true)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('a failed opt-out read fails every pair and sends nothing (an opt-out could be hidden)', async () => {
    const db = makeSb({ prefsError: true })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    expect(res.pairs.every((p) => p.status === 'skipped' && p.skipped === 'failed')).toBe(true)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('RPC error -> every claimed-candidate pair failed; nothing counted as sent; skips that never reached the RPC keep their reason', async () => {
    const db = makeSb({ prefs: { u2: OFF }, rpc: { data: null, error: { message: 'rpc boom' } } })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dG:day']).toMatchObject({ skipped: 'opted_out' })
    for (const k of ['dB:day', 'dA:night', 'dA:day', 'dD:day']) expect(byKey[k]).toMatchObject({ status: 'skipped', skipped: 'failed' })
  })

  it('an unrecognised reply (no error) is a failure, never a send', async () => {
    for (const rpc of [{ data: null, error: null }, { data: { pairs: [] , recipients: [] }, error: null }, { data: { status: 'sent' }, error: null }]) {
      const res = await sendDqConfirmPostDigest(makeSb({ rpc }).sb, input)
      expect(res.pairs.every((p) => p.status === 'skipped' && p.skipped === 'failed')).toBe(true)
    }
  })

  it('a reply whose pairs do not line up with what was sent is a failure', async () => {
    const swapped = (a: RpcArgs) => { const r = fakeRpc(a); r.pairs.reverse(); return { data: r, error: null } }
    const res = await sendDqConfirmPostDigest(makeSb({ rpc: swapped }).sb, input)
    expect(res.pairs.every((p) => p.status === 'skipped' && p.skipped === 'failed')).toBe(true)
  })

  it('registry off / dispatch skip -> registry_disabled for every pair, no RPC', async () => {
    getNotificationMeta.mockResolvedValue({ enabled: false, channels: ['in_app'] })
    const db = makeSb()
    expect((await sendDqConfirmPostDigest(db.sb, input)).pairs.every((p) => p.status === 'skipped' && p.skipped === 'registry_disabled')).toBe(true)
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    resolveDispatch.mockResolvedValue({ mode: 'skip' })
    expect((await sendDqConfirmPostDigest(db.sb, input)).pairs.every((p) => p.status === 'skipped' && p.skipped === 'registry_disabled')).toBe(true)
    expect(db.rpcCalls).toHaveLength(0)
  })
})

describe('sendDqConfirmPostDigest: stale logins, post-RPC faults, ids', () => {
  it('a pair whose logins are all stale comes back skipped no_recipient (the app reports it as no_login); the others are sent', async () => {
    // Gamma's only login is u2 (stale); Delta is shared with Cruz so it is still sent
    const db = makeSb({ stale: ['u2'] })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dG:day']).toEqual({ detId: 'dG', shift: 'day', status: 'skipped', skipped: 'no_recipient' })
    expect(byKey['dD:day']).toMatchObject({ status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 1 })
    expect(byKey['dA:day']).toMatchObject({ status: 'sent' })
  })

  it('a throw AFTER the RPC succeeded (here: a malformed recipients entry) still reports the delivered pairs as sent, never error', async () => {
    const db = makeSb({ rpc: (a) => ({ data: { ...fakeRpc(a, new Set(['dG:day'])), recipients: [null] }, error: null }) })
    const res = await sendDqConfirmPostDigest(db.sb, input)
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dA:day']).toMatchObject({ status: 'sent' })
    expect(byKey['dB:day']).toMatchObject({ status: 'sent' })
    expect(byKey['dG:day']).toMatchObject({ status: 'skipped', skipped: 'already_sent' })
    expect(res.pairs.some((p) => p.status === 'skipped' && p.skipped === 'failed')).toBe(false)
  })

  it('ids are matched case-insensitively: a mixed-case detId is sent, mapped and emailed (the RPC echoes it lowercased)', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    const mixed = [pair('D1-AbC', 'Alpha', 'day', [SA1a]), pair('D2-xYz', 'Beta', 'night', [SA1a])]
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, pairs: mixed, loadEmails: async () => ({ e1: 'juan@x.ph' }) })
    expect(res.pairs).toEqual([
      { detId: 'D1-AbC', shift: 'day', status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 1, emailed: 1 },
      { detId: 'D2-xYz', shift: 'night', status: 'sent', notifiedNames: ['Cruz, Juan'], notified: 1, emailed: 1 },
    ])
    expect(sendEmail.mock.calls[0][0].html).toContain('Beta (night shift)')
  })
})

describe('sendDqConfirmPostDigest: audience', () => {
  it('resolves the audience over the union of all logins (one call), and the configured watchers separately (a second)', async () => {
    await sendDqConfirmPostDigest(makeSb().sb, input)
    expect(resolveDispatch).toHaveBeenCalledTimes(2)
    expect(resolveDispatch).toHaveBeenCalledWith('personal', 'store_shifts.dq_confirm_post', { subjectGuardUserIds: ['u1', 'u1b', 'u2'] }, 'store-shifts')
  })

  it('legacy mode uses each pair\'s own logins', async () => {
    resolveDispatch.mockResolvedValue({ mode: 'legacy', channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null })
    const db = makeSb()
    await sendDqConfirmPostDigest(db.sb, input)
    expect(db.rpcCalls[0].args.p_rows.map((r) => r.recipient_id)).toEqual(['u1', 'u1b', 'u2'])
  })

  it('registry mode keeps only the audience\'s (active) logins; a pair left with none is opted_out, as in the single sender', async () => {
    // only u1 is an active profile: the audience keeps the subject logins that are active (no configured watchers)
    resolveDispatch.mockImplementation(async (_s: string, _k: string, ctx: { subjectGuardUserIds: string[] }) =>
      ({ mode: 'registry', recipientIds: ctx.subjectGuardUserIds.filter((id) => id === 'u1'), channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }))
    const db = makeSb()
    const res = await sendDqConfirmPostDigest(db.sb, input)
    expect(db.rpcCalls[0].args.p_rows.map((r) => r.recipient_id)).toEqual(['u1'])
    expect(res.pairs.find((p) => p.detId === 'dG')).toMatchObject({ status: 'skipped', skipped: 'opted_out' })
  })

  // The registry audience can hold CONFIGURED watchers (a specific user, or a role) next to the contextual subject_guard
  // logins. A configured watcher is reached by the per-store sender for EVERY store; a watcher who is ALSO the SA of one
  // selected store must not be demoted to that store alone. These mocks resolve like the real audience: the subject logins
  // passed in, PLUS the configured watchers whatever the subjects are.
  const reg = (recipientIds: string[]) => ({ mode: 'registry', recipientIds, channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null })
  const watching = (watchers: string[]) => async (_s: string, _k: string, ctx: { subjectGuardUserIds: string[] }) =>
    reg([...new Set([...ctx.subjectGuardUserIds, ...watchers])])

  it('an audience member that is no store login (a configured watcher) receives every claimed pair', async () => {
    resolveDispatch.mockImplementation(watching(['watcher']))
    const db = makeSb()
    await sendDqConfirmPostDigest(db.sb, input)
    const w = db.rpcCalls[0].args.p_rows.find((r) => r.recipient_id === 'watcher')
    expect(w).toMatchObject({ related_guard_id: null, pairs: [0, 1, 2, 3, 4] })
    // the store SAs still get only their own stores
    expect(db.rpcCalls[0].args.p_rows.find((r) => r.recipient_id === 'u2')).toMatchObject({ pairs: [3, 4] })
  })

  it('a configured watcher who is ALSO the SA of one selected store still receives EVERY claimed pair; the other SA only hers', async () => {
    const A = pair('dA', 'Alpha', 'day', [{ userId: 'saA', employeeId: 'eA', name: 'SA A' }])
    const B = pair('dB', 'Beta', 'day', [{ userId: 'saB', employeeId: 'eB', name: 'SA B' }])
    resolveDispatch.mockImplementation(watching(['saA'])) // saA is a specific configured user of the audience
    const db = makeSb()
    const res = await sendDqConfirmPostDigest(db.sb, { ...input, pairs: [A, B] })
    const rows = db.rpcCalls[0].args.p_rows
    expect(rows.find((r) => r.recipient_id === 'saA')).toMatchObject({ related_guard_id: 'eA', pairs: [0, 1] })
    expect(rows.find((r) => r.recipient_id === 'saB')).toMatchObject({ related_guard_id: 'eB', pairs: [1] })
    expect(rows).toHaveLength(2) // deduped per login
    expect(res.pairs.find((p) => p.detId === 'dB')).toMatchObject({ status: 'sent', notifiedNames: ['SA A', 'SA B'], notified: 2 })
  })

  it('a ROLE audience (every SA is a watcher) reaches every SA for every claimed pair, as the per-store sender would', async () => {
    const A = pair('dA', 'Alpha', 'day', [{ userId: 'saA', employeeId: 'eA', name: 'SA A' }])
    const B = pair('dB', 'Beta', 'day', [{ userId: 'saB', employeeId: 'eB', name: 'SA B' }])
    resolveDispatch.mockImplementation(watching(['saA', 'saB', 'otherSa']))
    const db = makeSb()
    await sendDqConfirmPostDigest(db.sb, { ...input, pairs: [A, B] })
    const rows = db.rpcCalls[0].args.p_rows
    expect(Object.fromEntries(rows.map((r) => [r.recipient_id, r.pairs]))).toEqual({ saA: [0, 1], saB: [0, 1], otherSa: [0, 1] })
  })

  it('the configured watchers are resolved WITHOUT the store logins, so they cannot be mistaken for them', async () => {
    resolveDispatch.mockImplementation(watching([]))
    await sendDqConfirmPostDigest(makeSb().sb, input)
    expect(resolveDispatch.mock.calls.map((c) => c[2])).toEqual([{ subjectGuardUserIds: ['u1', 'u1b', 'u2'] }, { subjectGuardUserIds: [] }])
  })

  it('a watcher who opted out is dropped like any other login', async () => {
    resolveDispatch.mockImplementation(watching(['watcher']))
    const db = makeSb({ prefs: { watcher: OFF } })
    await sendDqConfirmPostDigest(db.sb, input)
    expect(db.rpcCalls[0].args.p_rows.map((r) => r.recipient_id)).not.toContain('watcher')
  })
})

describe('sendDqConfirmPostDigest: email', () => {
  const emails = { e1: 'juan@x.ph', e2: 'ana@x.ph' } as Record<string, string | null>
  const enable = () => { process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'; getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] }) }

  it('email disabled (in-app registry channel): no address lookup, no send', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    const loadEmails = vi.fn(async () => emails)
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails })
    expect(loadEmails).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(res.pairs.every((p) => p.status === 'sent' && p.emailed === 0)).toBe(true)
  })

  it('email disabled (env flag off): no send', async () => {
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    const loadEmails = vi.fn(async () => emails)
    await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails })
    expect(loadEmails).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('ONE digest email per SA (not per login, not per store) listing all their stores', async () => {
    enable()
    const loadEmails = vi.fn(async () => emails)
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails })
    expect(loadEmails).toHaveBeenCalledWith(['e1', 'e2'])
    expect(sendEmail).toHaveBeenCalledTimes(2)
    const mailTo = (to: string) => sendEmail.mock.calls.map((c) => c[0]).find((m: { to: string }) => m.to === to)
    // Cruz: Alpha day + night, Beta, Delta = 4 stores
    expect(mailTo('juan@x.ph').subject).toBe('[Eagle Watch] Please confirm 4 store posts')
    expect(mailTo('juan@x.ph').html).toContain('<li>Alpha (day shift)</li><li>Alpha (night shift)</li><li>Beta (day shift)</li><li>Delta (day shift)</li>')
    // Reyes: Delta + Gamma
    expect(mailTo('ana@x.ph').subject).toBe('[Eagle Watch] Please confirm 2 store posts')
    expect(mailTo('juan@x.ph')).toMatchObject({ log: { source: 'personal', kind: 'store_shifts.dq_confirm_post', resourceType: 'detachments' } })
    // emailed counts per pair: Delta went out in both emails
    const byKey = Object.fromEntries(res.pairs.map((p) => [`${p.detId}:${p.shift}`, p]))
    expect(byKey['dD:day']).toMatchObject({ emailed: 2 })
    expect(byKey['dG:day']).toMatchObject({ emailed: 1 })
    expect(byKey['dB:day']).toMatchObject({ emailed: 1 })
  })

  it('an SA whose every pair was already sent (no card) gets no email; the email lists only stores whose card was inserted', async () => {
    enable()
    const loadEmails = vi.fn(async () => emails)
    await sendDqConfirmPostDigest(makeSb({ already: ['dG:day', 'dD:day'] }).sb, { ...input, loadEmails })
    expect(loadEmails).toHaveBeenCalledWith(['e1'])
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail.mock.calls[0][0].html).not.toContain('Delta')
  })

  it('an SA without an address is skipped; a failed send is not counted', async () => {
    enable()
    sendEmail.mockResolvedValueOnce({ ok: false })
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => ({ e1: 'juan@x.ph', e2: null }) })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(res.pairs.every((p) => p.status === 'sent' && p.emailed === 0)).toBe(true)
  })

  it('unreadable addresses or a throwing mailer never turn a delivered send into a failure', async () => {
    enable()
    const a = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => { throw new Error('pii down') } })
    expect(a.pairs.every((p) => p.status === 'sent')).toBe(true)
    sendEmail.mockRejectedValue(new Error('smtp'))
    const b = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => emails })
    expect(b.pairs.every((p) => p.status === 'sent' && p.emailed === 0)).toBe(true)
  })

  it('a send that hangs past the deadline is abandoned (the call returns), counted as cut off, and a late rejection is swallowed', async () => {
    enable()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let rejectLate: (e: Error) => void = () => {}
    sendEmail.mockImplementation(() => new Promise((_res, rej) => { rejectLate = rej }))
    const t0 = Date.now()
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => emails, emailDeadlineAt: t0 + 60 })
    expect(Date.now() - t0).toBeLessThan(400)
    expect(res.pairs.every((p) => p.status === 'sent' && p.emailed === 0)).toBe(true)
    expect(warn).toHaveBeenCalledWith('[dq-notify] digest emails cut off at deadline', { count: 2 })
    rejectLate(new Error('smtp late')) // must not surface as an unhandled rejection
    await new Promise((r) => setTimeout(r, 20))
    warn.mockRestore()
  })

  it('an address read that hangs past the deadline is abandoned too: no sends, every SA counted as cut off', async () => {
    enable()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: () => new Promise(() => {}), emailDeadlineAt: t0 + 60 })
    expect(Date.now() - t0).toBeLessThan(400)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(res.pairs.every((p) => p.status === 'sent')).toBe(true)
    expect(warn).toHaveBeenCalledWith('[dq-notify] digest emails cut off at deadline', { count: 2 })
    warn.mockRestore()
  })

  it('no warning when nothing was cut off', async () => {
    enable()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => emails, emailDeadlineAt: Date.now() + 5_000 })
    expect(warn).not.toHaveBeenCalled()
    expect(sendEmail).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('stops starting new emails once the time budget is spent', async () => {
    enable()
    const res = await sendDqConfirmPostDigest(makeSb().sb, { ...input, loadEmails: async () => emails, emailDeadlineAt: 1_000, now: () => 5_000 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(res.pairs.every((p) => p.status === 'sent')).toBe(true)
  })
})
