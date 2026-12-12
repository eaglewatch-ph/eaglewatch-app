// Query behaviour of delivery-status.ts, against a tiny in-memory PostgREST that
// applies the filters/orders it is given and caps every response at 1000 rows
// exactly like the real one. The pure cores are tested in delivery-status.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Row = { id: string; provider_message_id: string; event_type: string; recipients: string[]; occurred_at: string; bounce_type: string | null; bounce_sub_type: string | null; bounce_message: string | null }
type Op = [string, ...unknown[]]
const h = vi.hoisted(() => ({ rows: [] as Row[], calls: [] as Op[][], failWhen: null as null | ((ops: Op[]) => boolean) }))
const CEILING = 1000 // PostgREST max rows per response, whatever .limit() asks for

function run(ops: Op[]): { data: Row[] | null; error: { message: string } | null } {
  if (h.failWhen?.(ops)) return { data: null, error: { message: 'boom' } }
  let out = h.rows.filter((r) => ops.every(([m, col, v]) => {
    const val = (r as Record<string, unknown>)[col as string]
    if (m === 'in') return (v as unknown[]).includes(val)
    if (m === 'eq') return val === v
    if (m === 'overlaps') return (val as string[]).some((x) => (v as string[]).includes(x))
    if (m === 'contains') return (v as string[]).every((x) => (val as string[]).includes(x))
    if (m === 'gte') return (val as string) >= (v as string)
    if (m === 'gt') return (val as string) > (v as string)
    return true
  }))
  const orders = ops.filter((o) => o[0] === 'order') as ['order', string, { ascending: boolean }][]
  out = [...out].sort((a, b) => {
    for (const [, col, { ascending }] of orders) {
      const x = String((a as Record<string, unknown>)[col]); const y = String((b as Record<string, unknown>)[col])
      if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1)
    }
    return 0
  })
  const range = ops.find((o) => o[0] === 'range') as ['range', number, number] | undefined
  const limit = ops.find((o) => o[0] === 'limit') as ['limit', number] | undefined
  const from = range ? range[1] : 0
  const want = range ? range[2] - range[1] + 1 : (limit ? limit[1] : Infinity)
  return { data: out.slice(from, from + Math.min(want, CEILING)), error: null }
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const ops: Op[] = [['from', table]]
      h.calls.push(ops)
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'overlaps', 'contains', 'gte', 'gt', 'order', 'range', 'limit']) b[m] = (...a: unknown[]) => { ops.push([m, ...a]); return b }
      b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run(ops)).then(res, rej)
      return b
    },
  }),
}))

import { getKnownBouncedAddresses, getKnownBouncedLookup, getDeliveryForMessages } from './delivery-status'

const NOW = '2026-10-06T00:00:00.000Z'
let n = 0
const ev = (p: Partial<Row>): Row => ({ id: `e${String(n++).padStart(6, '0')}`, provider_message_id: 'm1', event_type: 'delivered', recipients: ['a@x.co'], occurred_at: NOW, bounce_type: null, bounce_sub_type: null, bounce_message: null, ...p })
const minutesAfter = (iso: string, i: number) => new Date(Date.parse(iso) + i * 60_000).toISOString()
const isDeliveredCheck = (ops: Op[]) => ops.some((o) => o[0] === 'eq' && o[1] === 'event_type' && o[2] === 'delivered')
const isBadRead = (ops: Op[]) => ops.some((o) => o[0] === 'in' && o[1] === 'event_type')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
  h.rows = []; h.calls = []; h.failWhen = null; n = 0
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('getKnownBouncedAddresses', () => {
  it('warns on the newest hard bounce even behind 1,200 older bad events (no silent 1000-row cut)', async () => {
    for (let i = 0; i < 1200; i++) h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['busy@x.co'], occurred_at: minutesAfter('2026-03-01T00:00:00.000Z', i) }))
    h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['late@x.co'], occurred_at: '2026-09-01T00:00:00.000Z', bounce_message: 'mailbox gone' }))
    const w = await getKnownBouncedAddresses(['busy@x.co', 'LATE@x.co'])
    expect(w.map((x) => x.email)).toEqual(['busy@x.co', 'late@x.co'])
    expect(w[1]).toEqual({ email: 'late@x.co', occurredAt: '2026-09-01T00:00:00.000Z', reason: 'mailbox gone' })
  })

  it('a delivery after the bounce clears it, even when 1,200 other events sit between them', async () => {
    h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['a@x.co'], occurred_at: '2025-11-01T00:00:00.000Z' }))
    for (let i = 0; i < 1200; i++) h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['busy@x.co'], occurred_at: minutesAfter('2026-01-01T00:00:00.000Z', i) }))
    for (let i = 0; i < 3000; i++) h.rows.push(ev({ event_type: 'delivered', recipients: ['a@x.co'], occurred_at: minutesAfter('2025-10-10T00:00:00.000Z', i) })) // older than the bounce
    h.rows.push(ev({ event_type: 'delivered', recipients: ['a@x.co'], occurred_at: '2026-07-01T00:00:00.000Z' }))
    const w = await getKnownBouncedAddresses(['a@x.co', 'busy@x.co'])
    expect(w.map((x) => x.email)).toEqual(['busy@x.co'])
    // exactly one delivered question per bad address, newest-first, one row, after the latest bad signal
    const checks = h.calls.filter(isDeliveredCheck)
    expect(checks).toHaveLength(2)
    const forA = checks.find((ops) => ops.some((o) => o[0] === 'contains' && JSON.stringify(o[2]) === '["a@x.co"]'))!
    expect(forA).toContainEqual(['gt', 'occurred_at', '2025-11-01T00:00:00.000Z'])
    expect(forA).toContainEqual(['order', 'occurred_at', { ascending: false }])
    expect(forA).toContainEqual(['limit', 1])
  })

  it('a Temporary bounce neither warns nor triggers a delivered check', async () => {
    h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Temporary', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    expect(await getKnownBouncedAddresses(['a@x.co'])).toEqual([])
    expect(h.calls.filter(isDeliveredCheck)).toHaveLength(0)
  })

  it('a delivery at the SAME instant as the bad signal does not clear it (strictly newer only)', async () => {
    h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    h.rows.push(ev({ event_type: 'delivered', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    expect((await getKnownBouncedAddresses(['a@x.co'])).map((x) => x.email)).toEqual(['a@x.co'])
  })

  it('more than 10 bad addresses: every one gets its delivered check (batches of 10) and the union is right', async () => {
    const addrs = Array.from({ length: 23 }, (_, i) => `b${String(i).padStart(2, '0')}@x.co`)
    for (const a of addrs) h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: [a], occurred_at: '2026-08-01T00:00:00.000Z' }))
    // every third address has healed since
    addrs.forEach((a, i) => { if (i % 3 === 0) h.rows.push(ev({ event_type: 'delivered', recipients: [a], occurred_at: '2026-09-01T00:00:00.000Z' })) })
    const w = await getKnownBouncedAddresses(addrs)
    expect(h.calls.filter(isDeliveredCheck)).toHaveLength(23)
    expect(w.map((x) => x.email)).toEqual(addrs.filter((_, i) => i % 3 !== 0))
  })

  it('getKnownBouncedLookup: failed is false on success, true when a read errors (so "could not check" never reads as "none")', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rows.push(ev({ event_type: 'complained', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    expect(await getKnownBouncedLookup(['a@x.co'])).toMatchObject({ failed: false, addresses: [{ email: 'a@x.co' }] })
    h.failWhen = isBadRead
    expect(await getKnownBouncedLookup(['a@x.co'])).toEqual({ addresses: [], failed: true })
    h.failWhen = isDeliveredCheck
    // the bad read worked: the known bounce keeps warning, and the lookup says the clearing check was incomplete
    expect(await getKnownBouncedLookup(['a@x.co'])).toMatchObject({ failed: true, addresses: [{ email: 'a@x.co' }] })
    expect(await getKnownBouncedLookup([])).toEqual({ addresses: [], failed: false })
  })

  it('a complaint warns like a hard bounce', async () => {
    h.rows.push(ev({ event_type: 'complained', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    expect((await getKnownBouncedAddresses(['a@x.co'])).map((x) => x.email)).toEqual(['a@x.co'])
  })

  it('reads the addresses 50 per request (URL rule), only bad event types, inside the 12-month window', async () => {
    const asked = Array.from({ length: 120 }, (_, i) => `p${i}@x.co`)
    await getKnownBouncedAddresses(asked)
    const reads = h.calls.filter(isBadRead)
    expect(reads.map((ops) => (ops.find((o) => o[0] === 'overlaps')![2] as string[]).length)).toEqual([50, 50, 20])
    for (const ops of reads) {
      expect(ops).toContainEqual(['in', 'event_type', ['bounced', 'complained']])
      expect(ops).toContainEqual(['gte', 'occurred_at', '2025-10-06T00:00:00.000Z'])
    }
  })

  it('a failed bad-event read → no warnings and a [delivery-status] log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.failWhen = isBadRead
    expect(await getKnownBouncedAddresses(['a@x.co'])).toEqual([])
    expect(err).toHaveBeenCalledWith('[delivery-status] bounce lookup failed', { error: expect.objectContaining({ message: 'boom' }) })
  })

  it('C14: a failed delivered check keeps the known bounce warning (and logs) instead of dropping everything', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: ['a@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    h.failWhen = isDeliveredCheck
    expect((await getKnownBouncedAddresses(['a@x.co'])).map((x) => x.email)).toEqual(['a@x.co'])
    expect(err).toHaveBeenCalledWith('[delivery-status] bounce clearing check failed', { error: expect.objectContaining({ message: 'boom' }) })
  })

  it('C14: one clearing check fails, the others succeed → the cleared address stays cleared, the unproven one still warns, failed: true', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const a of ['ok@x.co', 'healed@x.co', 'flaky@x.co']) h.rows.push(ev({ event_type: 'bounced', bounce_type: 'Permanent', recipients: [a], occurred_at: '2026-08-01T00:00:00.000Z' }))
    h.rows.push(ev({ event_type: 'delivered', recipients: ['healed@x.co'], occurred_at: '2026-09-01T00:00:00.000Z' }))
    h.failWhen = (ops) => isDeliveredCheck(ops) && ops.some((o) => o[0] === 'contains' && JSON.stringify(o[2]) === '["flaky@x.co"]')
    const r = await getKnownBouncedLookup(['ok@x.co', 'healed@x.co', 'flaky@x.co'])
    expect(r.failed).toBe(true)
    expect(r.addresses.map((x) => x.email)).toEqual(['flaky@x.co', 'ok@x.co'])
  })
})

describe('getDeliveryForMessages', () => {
  it('chunks ids 50 per request and merges every chunk', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `m${i}`)
    for (const id of ids) h.rows.push(ev({ provider_message_id: id }))
    const out = await getDeliveryForMessages(ids)
    const chunks = h.calls.map((ops) => (ops.find((o) => o[0] === 'in' && o[1] === 'provider_message_id')![2] as string[]).length)
    expect(chunks).toEqual([50, 50, 50])
    expect(out.size).toBe(150)
    expect(out.get('m149')?.get('a@x.co')?.status).toBe('delivered')
  })

  it('pages a chunk past the 1000-row ceiling (one message to 1,200 recipients keeps all 1,200)', async () => {
    for (let i = 0; i < 1200; i++) h.rows.push(ev({ provider_message_id: 'big', recipients: [`r${i}@x.co`] }))
    const out = await getDeliveryForMessages(['big'])
    expect(out.get('big')?.size).toBe(1200)
  })

  it('a read error → empty map (the page renders its empty state) and a log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rows.push(ev({ provider_message_id: 'm1' }))
    h.failWhen = () => true
    expect((await getDeliveryForMessages(['m1'])).size).toBe(0)
    expect(err).toHaveBeenCalledWith('[delivery-status] lookup failed', { error: expect.objectContaining({ message: 'boom' }) })
  })
})
