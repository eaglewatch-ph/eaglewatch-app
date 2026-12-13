import { describe, it, expect, vi, beforeEach } from 'vitest'

// The discipline-case notice outbox (#3416): a committed request_back_to_duty with rbtd_is_discipline_case = true and discipline_notice_sent_at NULL owes the admins one notice.
// The in-memory client below stands in for the service-role client on guard_movement_reports (eq, is, lt, lte, or, order, limit, select, update).

type Row = Record<string, any>
const { send } = vi.hoisted(() => ({ send: vi.fn<(kind: string, ctx: Record<string, unknown>, opts?: unknown) => Promise<boolean>>() }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('../notifications', () => ({ fireMovementNotification: send }))

import { deliverDisciplineNotice, sweepDisciplineNotices, DISCIPLINE_NOTICE_LEASE_MS } from '../discipline-notice'

const NOW = Date.parse('2027-02-15T10:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const MIN = 60_000

function makeDb(rows: Row[]) {
  const fake = { rows, failStamp: false, failRead: false, failInbox: false, inbox: [] as string[] }   // inbox: movement ids that already have a notifications row
  function builder() {
    let op = 'select'; let payload: Row = {}; let limit = Infinity
    const f: ((r: Row) => boolean)[] = []
    let order = false; let tokenChecked = false
    const b: Record<string, any> = {}
    b.update = (p: Row) => { op = 'update'; payload = p; return b }
    b.select = () => b
    b.eq = (c: string, v: unknown) => { if (c === 'discipline_notice_claim') tokenChecked = true; f.push((r) => r[c] === v); return b }
    b.is = (c: string) => { f.push((r) => r[c] == null); return b }
    b.lt = (c: string, v: string) => { f.push((r) => r[c] < v); return b }
    b.lte = (c: string, v: string) => { f.push((r) => r[c] <= v); return b }
    b.or = (s: string) => {
      const ks = /^created_at\.gt\.(.+),and\(created_at\.eq\.(.+),id\.gt\.(.+)\)$/.exec(s)
      if (ks) { f.push((r) => r.created_at > ks[1] || (r.created_at === ks[2] && r.id > ks[3])); return b }
      const lim = /discipline_notice_claimed_at\.lt\.(.+)$/.exec(s)![1]; f.push((r) => r.discipline_notice_claim == null || r.discipline_notice_claimed_at < lim); return b
    }
    b.order = () => { order = true; return b }
    b.limit = (n: number) => { limit = n; return b }
    const run = () => {
      if (op === 'select' && fake.failRead) return { data: null, error: { code: 'XX000' } }
      if (op === 'update' && fake.failStamp && tokenChecked && payload.discipline_notice_sent_at) {
        // the token-checked stamp errors (the notice went out, the row could not be marked)
        return { data: null, error: { code: 'XX000' } }
      }
      let matched = fake.rows.filter((r) => f.every((p) => p(r)))
      if (order) matched = [...matched].sort((x, y) => (x.created_at + x.id < y.created_at + y.id ? -1 : 1))
      matched = matched.slice(0, limit)
      if (op === 'update') for (const r of matched) Object.assign(r, payload)
      return { data: structuredClone(matched), error: null }
    }
    b.then = (resolve: (v: unknown) => void) => resolve(run())
    return b
  }
  function inboxQuery() {
    let movementId: unknown
    const q: Record<string, any> = {}
    q.select = () => q
    q.eq = (c: string, v: unknown) => { if (c === 'related_movement_id') movementId = v; return q }
    q.limit = () => q
    q.then = (resolve: (v: unknown) => void) => resolve(fake.failInbox ? { data: null, error: { code: 'XX000' } } : { data: fake.inbox.includes(movementId as string) ? [{ id: 'n1' }] : [], error: null })
    return q
  }
  return { fake, admin: { from: (t: string) => {
    if (t === 'notifications') return inboxQuery()
    if (t !== 'guard_movement_reports') throw new Error('unexpected table ' + t)
    return builder()
  } } as never }
}

const owed = (id: string, over: Row = {}): Row => ({
  id, guard_id: 'g-' + id, detachment_id: 'd-1', movement_type: 'request_back_to_duty', rbtd_is_discipline_case: true, rbtd_violation_count: 2,
  submitted_by: 'u-sup', created_at: ago(5 * MIN), discipline_notice_sent_at: null, discipline_notice_claim: null, discipline_notice_claimed_at: null, ...over,
})
const opts = { now: () => NOW }

beforeEach(() => {
  send.mockReset()
  send.mockResolvedValue(true)
})

describe('a committed discipline-case request whose submit reply was lost (#3416)', () => {
  // Catches the bug: the first attempt committed but returned before notifying, and the retry's refusal exits too, so nothing is ever sent.
  it('the sweep delivers its notice once, with the row\'s own fields, and stamps it', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 1, sent: 1, failed: 0, abandoned: 0 })
    expect(send).toHaveBeenCalledExactlyOnceWith('movement_discipline_case_filed',
      { movementId: 'm1', guardId: 'g-m1', detachmentId: 'd-1', movementType: 'request_back_to_duty', actorUserId: 'u-sup', violationCount: 2 }, { client: admin })
    expect(fake.rows[0].discipline_notice_sent_at).toBe(new Date(NOW).toISOString())
    expect(fake.rows[0].discipline_notice_claim).toBeNull()
    // and the next run finds nothing owed
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0 })
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('deliverDisciplineNotice', () => {
  // Catches a failed fan-out being stamped as sent (the notice would be lost for good) or leaving the row locked until the lease runs out.
  it('a failed send keeps the row owed and releases the claim', async () => {
    send.mockResolvedValue(false)
    const { fake, admin } = makeDb([owed('m1')])
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('failed')
    expect(fake.rows[0].discipline_notice_sent_at).toBeNull()
    expect(fake.rows[0].discipline_notice_claim).toBeNull()
    send.mockResolvedValue(true)
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('sent')
  })

  // Same catch for a send that throws instead of reporting false.
  it('a send that throws keeps the row owed and never throws out of the module', async () => {
    send.mockRejectedValue(new Error('boom'))
    const { fake, admin } = makeDb([owed('m1')])
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('failed')
    expect(fake.rows[0].discipline_notice_sent_at).toBeNull()
  })

  // Catches the submit's live delivery and the sweep (or a retry's kick) both sending: two admins' inboxes would each get the notice twice.
  it('two concurrent deliveries send once', async () => {
    const { admin } = makeDb([owed('m1')])
    const outcomes = await Promise.all([deliverDisciplineNotice(admin, 'm1', opts), deliverDisciplineNotice(admin, 'm1', opts)])
    expect([...outcomes].sort()).toEqual(['not_owed', 'sent'])
    expect(send).toHaveBeenCalledTimes(1)
  })

  // Catches a repeat of a notice already in the inbox: rows the old app notified between the migration and this deploy (or whose stamp errored) would be sent to the admins a second time.
  it('a movement that already has its inbox notice is stamped without sending again', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    fake.inbox.push('m1')
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('sent')
    expect(send).not.toHaveBeenCalled()
    expect(fake.rows[0].discipline_notice_sent_at).toBe(new Date(NOW).toISOString())
  })

  // Catches an unreadable inbox reading as "no notice yet": the notice would be sent again when it may already be out.
  it('an inbox check that errors sends nothing, releases the claim and keeps the row owed', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    fake.failInbox = true
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('failed')
    expect(send).not.toHaveBeenCalled()
    expect(fake.rows[0].discipline_notice_sent_at).toBeNull()
    expect(fake.rows[0].discipline_notice_claim).toBeNull()
    fake.failInbox = false
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('sent')
  })

  // Catches a notice for a request that is not a discipline case (or already stamped, or another movement type) being sent.
  it.each([
    ['not a discipline case', { rbtd_is_discipline_case: false }],
    ['flag unknown (NULL)', { rbtd_is_discipline_case: null }],
    ['already stamped', { discipline_notice_sent_at: ago(MIN) }],
    ['another movement type', { movement_type: 'on_sick_leave' }],
  ])('%s: nothing is sent', async (_n, over) => {
    const { admin } = makeDb([owed('m1', over)])
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('not_owed')
    expect(send).not.toHaveBeenCalled()
  })

  // Catches a crashed deliverer locking the notice forever (a stale claim must be taken over) and a live one being stolen from (a fresh claim must not).
  it('takes over a claim older than the lease, leaves a fresh one alone', async () => {
    const { admin: fresh } = makeDb([owed('m1', { discipline_notice_claim: 'other', discipline_notice_claimed_at: ago(DISCIPLINE_NOTICE_LEASE_MS - MIN) })])
    expect(await deliverDisciplineNotice(fresh, 'm1', opts)).toBe('not_owed')
    expect(send).not.toHaveBeenCalled()
    const { admin: stale } = makeDb([owed('m1', { discipline_notice_claim: 'other', discipline_notice_claimed_at: ago(DISCIPLINE_NOTICE_LEASE_MS + MIN) })])
    expect(await deliverDisciplineNotice(stale, 'm1', opts)).toBe('sent')
  })

  // Catches the stamp error being reported as sent: the row is still owed, so it must read as failed (it is delivered again after the lease, at-least-once).
  it('a stamp that cannot be written reads as failed and the row stays owed', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    fake.failStamp = true
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('failed')
    expect(fake.rows[0].discipline_notice_sent_at).toBeNull()
  })
})

describe('sweepDisciplineNotices', () => {
  // Catches the sweep racing the submit that is still delivering the notice it just filed.
  it('leaves a row filed less than two minutes ago to the live path', async () => {
    const { admin } = makeDb([owed('m1', { created_at: ago(MIN) })])
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  // Catches a notice owed for days being sent late, or silently dropped: it is given up, stamped, and counted so the run reports degraded.
  it('gives up a row owed for more than 24 hours, sends nothing for it, and counts it', async () => {
    const { fake, admin } = makeDb([owed('old', { created_at: ago(25 * 60 * MIN) }), owed('m2')])
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 1, sent: 1, failed: 0, abandoned: 1 })
    expect(send).toHaveBeenCalledExactlyOnceWith('movement_discipline_case_filed', expect.objectContaining({ movementId: 'm2' }), expect.anything())
    expect(fake.rows.find((r) => r.id === 'old')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches one failing row stopping the rest, and a failure not being reported (the route turns failed > 0 into a degraded run).
  it('one failing row never stops the others and is counted failed', async () => {
    send.mockImplementation(async (_k, ctx) => ctx.movementId !== 'm1')
    const { fake, admin } = makeDb([owed('m1'), owed('m2', { created_at: ago(4 * MIN) })])
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 2, sent: 1, failed: 1, abandoned: 0 })
    expect(fake.rows.find((r) => r.id === 'm1')!.discipline_notice_sent_at).toBeNull()
    expect(fake.rows.find((r) => r.id === 'm2')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches the same 20 oldest rows being picked on every run: 20 rows that keep failing would hide a deliverable row filed after them until it is given up.
  it('keeps reading past a first batch of rows that keep failing', async () => {
    const stuck = Array.from({ length: 20 }, (_, i) => owed('s' + String(i).padStart(2, '0'), { created_at: ago((60 - i) * MIN) }))
    const { fake, admin } = makeDb([...stuck, owed('later', { created_at: ago(5 * MIN) })])
    send.mockImplementation(async (_k, ctx) => ctx.movementId === 'later')
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 21, sent: 1, failed: 20, abandoned: 0 })
    expect(fake.rows.find((r) => r.id === 'later')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches an unreadable outbox reading as "nothing owed": the run must fail, not report green.
  it('throws when the owed rows cannot be read', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    fake.failRead = true
    await expect(sweepDisciplineNotices(admin, opts)).rejects.toThrow('discipline notice read failed')
  })
})
