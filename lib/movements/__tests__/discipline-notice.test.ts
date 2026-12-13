import { describe, it, expect, vi, beforeEach } from 'vitest'

// The discipline-case notice outbox (#3416): a committed request_back_to_duty with rbtd_is_discipline_case = true and discipline_notice_sent_at NULL owes the admins one notice.
// The in-memory client below stands in for the service-role client on guard_movement_reports (eq, is, lt, lte, gt, or, order, limit, select incl. head counts, update).

type Row = Record<string, any>
const { send } = vi.hoisted(() => ({ send: vi.fn<(kind: string, ctx: Record<string, unknown>, opts?: unknown) => Promise<boolean>>() }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('../notifications', () => ({ fireMovementNotification: send }))

import { deliverDisciplineNotice, sweepDisciplineNotices, DISCIPLINE_NOTICE_LEASE_MS, DISCIPLINE_NOTICE_BACKOFF_BASE_MS, DISCIPLINE_NOTICE_BACKOFF_MAX_MS } from '../discipline-notice'

const NOW = Date.parse('2027-02-15T10:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const MIN = 60_000

type Pred = (r: Row) => boolean
function splitTop(s: string): string[] {
  const parts: string[] = []; let depth = 0; let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(cur); cur = '' } else cur += ch
  }
  parts.push(cur)
  return parts
}
// A PostgREST logic tree: the items of `or(...)` / the top level are OR'd, the items of `and(...)` AND'd; a leaf is `col.op.value`.
function parseItems(s: string, mode: 'and' | 'or'): Pred {
  const preds = splitTop(s).map((x) => x.trim()).map((it): Pred => {
    const g = /^(and|or)\((.*)\)$/.exec(it)
    if (g) return parseItems(g[2], g[1] as 'and' | 'or')
    const m = /^([a-z_]+)\.(is|eq|lt|lte|gt|gte)\.(.+)$/.exec(it)
    if (!m) throw new Error('unparseable filter: ' + it)
    const [, c, op, v] = m
    return (r) => op === 'is' ? r[c] == null : op === 'eq' ? r[c] === v : op === 'lt' ? r[c] < v : op === 'lte' ? r[c] <= v : op === 'gt' ? r[c] > v : r[c] >= v
  })
  return (r) => (mode === 'and' ? preds.every((p) => p(r)) : preds.some((p) => p(r)))
}

function makeDb(rows: Row[]) {
  const fake = { rows, failStamp: false, failRead: false, failCount: false, failInbox: false, inbox: [] as string[] }   // inbox: movement ids that already have a notifications row
  function builder() {
    let op = 'select'; let payload: Row = {}; let limit = Infinity
    const f: ((r: Row) => boolean)[] = []
    let order = false; let tokenChecked = false
    const b: Record<string, any> = {}
    b.update = (p: Row) => { op = 'update'; payload = p; return b }
    let head = false
    b.select = (_cols?: string, o?: { head?: boolean }) => { if (o?.head) head = true; return b }
    b.gt = (c: string, v: string) => { f.push((r) => r[c] > v); return b }
    b.eq = (c: string, v: unknown) => { if (c === 'discipline_notice_claim') tokenChecked = true; f.push((r) => r[c] === v); return b }
    b.is = (c: string) => { f.push((r) => r[c] == null); return b }
    b.lt = (c: string, v: string) => { f.push((r) => r[c] < v); return b }
    b.lte = (c: string, v: string) => { f.push((r) => r[c] <= v); return b }
    // .or() takes a PostgREST logic tree: leaves `col.op.value`, groups `and(...)` / `or(...)`, nested to any depth. Evaluate it for real so a wrongly built filter string fails here.
    b.or = (s: string) => { const t = parseItems(s, 'or'); f.push((r) => t(r)); return b }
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
      if (head && fake.failCount) return { data: null, count: null, error: { code: 'XX000' } }
      if (head) return { data: null, count: matched.length, error: null }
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
  submitted_by: 'u-sup', created_at: ago(5 * MIN), discipline_notice_sent_at: null, discipline_notice_claim: null, discipline_notice_claimed_at: null,
  discipline_notice_attempts: 0, discipline_notice_next_attempt_at: null, ...over,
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
    expect(res).toEqual({ scanned: 1, sent: 1, failed: 0, abandoned: 0, waiting: 0 })
    expect(send).toHaveBeenCalledExactlyOnceWith('movement_discipline_case_filed',
      { movementId: 'm1', guardId: 'g-m1', detachmentId: 'd-1', movementType: 'request_back_to_duty', actorUserId: 'u-sup', violationCount: 2 }, { client: admin })
    expect(fake.rows[0].discipline_notice_sent_at).toBe(new Date(NOW).toISOString())
    expect(fake.rows[0].discipline_notice_claim).toBeNull()
    // and the next run finds nothing owed
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 0 })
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

  // Catches a failed delivery leaving no trace on the row: the sweep would retry it first on every run (#118) and could not tell a row that failed once from one that failed ten times.
  it('a failed send records the back-off: attempts + 1 and a next attempt in the future, doubling and capped', async () => {
    send.mockResolvedValue(false)
    const { fake, admin } = makeDb([owed('m1')])
    let t = NOW
    const o = { now: () => t }
    const expected = [DISCIPLINE_NOTICE_BACKOFF_BASE_MS, 2 * DISCIPLINE_NOTICE_BACKOFF_BASE_MS, 4 * DISCIPLINE_NOTICE_BACKOFF_BASE_MS, DISCIPLINE_NOTICE_BACKOFF_MAX_MS, DISCIPLINE_NOTICE_BACKOFF_MAX_MS]
    for (const [i, delay] of expected.entries()) {
      expect(await deliverDisciplineNotice(admin, 'm1', o)).toBe('failed')
      expect(fake.rows[0].discipline_notice_attempts).toBe(i + 1)
      expect(fake.rows[0].discipline_notice_next_attempt_at).toBe(new Date(t + delay).toISOString())
      expect(fake.rows[0].discipline_notice_claim).toBeNull()
      t += delay
    }
    expect(DISCIPLINE_NOTICE_BACKOFF_MAX_MS).toBe(2 * 60 * MIN)
  })

  // Catches the back-off being applied to the live paths: the submit kick and the guard-retry kick call this function directly and must still deliver a row the sweep is holding back.
  it('a direct delivery ignores the back-off', async () => {
    const { fake, admin } = makeDb([owed('m1', { discipline_notice_attempts: 3, discipline_notice_next_attempt_at: new Date(NOW + 60 * MIN).toISOString() })])
    expect(await deliverDisciplineNotice(admin, 'm1', opts)).toBe('sent')
    expect(fake.rows[0].discipline_notice_sent_at).not.toBeNull()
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
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  // Catches a notice owed for days being sent late, or silently dropped: it is given up, stamped, and counted so the run reports degraded.
  it('gives up a row owed for more than 24 hours, sends nothing for it, and counts it', async () => {
    const { fake, admin } = makeDb([owed('old', { created_at: ago(25 * 60 * MIN) }), owed('m2')])
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 1, sent: 1, failed: 0, abandoned: 1, waiting: 0 })
    expect(send).toHaveBeenCalledExactlyOnceWith('movement_discipline_case_filed', expect.objectContaining({ movementId: 'm2' }), expect.anything())
    expect(fake.rows.find((r) => r.id === 'old')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches one failing row stopping the rest, and a failure not being reported (the route turns failed > 0 into a degraded run).
  it('one failing row never stops the others and is counted failed', async () => {
    send.mockImplementation(async (_k, ctx) => ctx.movementId !== 'm1')
    const { fake, admin } = makeDb([owed('m1'), owed('m2', { created_at: ago(4 * MIN) })])
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 2, sent: 1, failed: 1, abandoned: 0, waiting: 1 })
    expect(fake.rows.find((r) => r.id === 'm1')!.discipline_notice_sent_at).toBeNull()
    expect(fake.rows.find((r) => r.id === 'm2')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches the same 20 oldest rows being picked on every run: 20 rows that keep failing would hide a deliverable row filed after them until it is given up.
  it('keeps reading past a first batch of rows that keep failing', async () => {
    const stuck = Array.from({ length: 20 }, (_, i) => owed('s' + String(i).padStart(2, '0'), { created_at: ago((60 - i) * MIN) }))
    const { fake, admin } = makeDb([...stuck, owed('later', { created_at: ago(5 * MIN) })])
    send.mockImplementation(async (_k, ctx) => ctx.movementId === 'later')
    const res = await sweepDisciplineNotices(admin, opts)
    expect(res).toEqual({ scanned: 21, sent: 1, failed: 20, abandoned: 0, waiting: 20 })
    expect(fake.rows.find((r) => r.id === 'later')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches (#118) the same oldest rows being retried first on every run: 21+ older rows that keep failing slowly spend each run's start budget, and a deliverable row filed after them
  // is never attempted before its 24 h give-up. With the persisted back-off, rows that failed are skipped until due, so the later row is reached within a few runs.
  it('rows backed off after a failure are skipped, so a later deliverable row is reached across runs', async () => {
    const stuck = Array.from({ length: 24 }, (_, i) => owed('s' + String(i).padStart(2, '0'), { created_at: ago((90 - i) * MIN) }))
    const { fake, admin } = makeDb([...stuck, owed('later', { created_at: ago(5 * MIN) })])
    let t = NOW
    // every attempt on a stuck row takes 5 s; a run may START rows for 40 s, so it gets through 9 rows
    send.mockImplementation(async (_k, ctx) => { if (ctx.movementId === 'later') return true; t += 5_000; return false })
    for (let run = 0; run < 12 && fake.rows.find((r) => r.id === 'later')!.discipline_notice_sent_at === null; run++) {
      await sweepDisciplineNotices(admin, { now: () => t, startRowsUntil: t + 40_000 })
      t += 15 * MIN   // the cron period
    }
    expect(fake.rows.find((r) => r.id === 'later')!.discipline_notice_sent_at).not.toBeNull()
    expect(t - NOW).toBeLessThan(4 * 60 * MIN)   // far inside the 24 h give-up
  })

  // Catches the due filter being lost on a page after the cursor (a backed-off row sitting after the cursor would be read and retried early), or the cursor repeating a row.
  it('a row whose next attempt is in the future is not read, even after the cursor; a due or never-tried row is', async () => {
    const future = new Date(NOW + 10 * MIN).toISOString()
    const past = new Date(NOW - MIN).toISOString()
    const { admin } = makeDb([
      owed('held1', { created_at: ago(30 * MIN), discipline_notice_next_attempt_at: future }),
      owed('due1', { created_at: ago(20 * MIN), discipline_notice_next_attempt_at: past }),
      owed('held2', { created_at: ago(15 * MIN), discipline_notice_next_attempt_at: future }),
      owed('due2', { created_at: ago(12 * MIN), discipline_notice_next_attempt_at: past }),
      owed('fresh', { created_at: ago(10 * MIN) }),
    ])
    // a batch of 1 forces the keyset cursor onto every page after the first
    const res = await sweepDisciplineNotices(admin, { ...opts, limit: 1 })
    expect(res).toEqual({ scanned: 3, sent: 3, failed: 0, abandoned: 0, waiting: 2 })
    expect(send.mock.calls.map((c) => c[1].movementId)).toEqual(['fresh', 'due1', 'due2'])
  })

  // Catches (#118) rows that are due for a retry using up the start budget ahead of a notice that has never been tried: with enough older retries every run would end before reaching it.
  it('rows never tried are delivered before due retries, whatever their age', async () => {
    const past = new Date(NOW - MIN).toISOString()
    const retries = Array.from({ length: 5 }, (_, i) => owed('r' + i, { created_at: ago((60 - i) * MIN), discipline_notice_attempts: 1, discipline_notice_next_attempt_at: past }))
    const { fake, admin } = makeDb([...retries, owed('newer', { created_at: ago(5 * MIN) })])
    let t = NOW
    send.mockImplementation(async (_k, ctx) => { if (ctx.movementId === 'newer') return true; t += 5_000; return false })
    // the start budget allows exactly one row to be started
    await sweepDisciplineNotices(admin, { now: () => t, startRowsUntil: NOW })
    expect(fake.rows.find((r) => r.id === 'newer')!.discipline_notice_sent_at).not.toBeNull()
  })

  // Catches Cron health reading Healthy while notices wait out a back-off: the run must report how many owed rows are waiting for a retry.
  it('reports the owed rows that are waiting for a retry', async () => {
    const { admin } = makeDb([owed('held', { discipline_notice_attempts: 2, discipline_notice_next_attempt_at: new Date(NOW + 10 * MIN).toISOString() })])
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 1 })
  })

  // Catches an unreadable waiting count reading as "nothing waiting": with every owed row backed off the run would report skipped and healthy.
  it('flags an unreadable waiting count on the result (no delivery is counted unsuccessful), so the run reports degraded', async () => {
    const { fake, admin } = makeDb([owed('held', { discipline_notice_attempts: 2, discipline_notice_next_attempt_at: new Date(NOW + 10 * MIN).toISOString() })])
    fake.failCount = true
    expect(await sweepDisciplineNotices(admin, opts)).toEqual({ scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 0, waitingUnknown: true })
  })

  // Catches an unreadable outbox reading as "nothing owed": the run must fail, not report green.
  it('throws when the owed rows cannot be read', async () => {
    const { fake, admin } = makeDb([owed('m1')])
    fake.failRead = true
    await expect(sweepDisciplineNotices(admin, opts)).rejects.toThrow('discipline notice read failed')
  })
})
