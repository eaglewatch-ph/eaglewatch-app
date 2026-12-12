import { describe, expect, it } from 'vitest'
import { closedStoreLinkable, loadUnsentIncidentDays, loadUnsentIncidentDaysByDetachment, UNSENT_STATES } from '../closed-store-link'
import { makeFakeAdmin } from './fake-admin'

// Closed 2026-11-13 PHT (stored as the previous UTC evening).
const CLOSED = '2026-11-12T16:00:00Z'
const picker = { allowNoIncidents: false }
const server = { allowNoIncidents: true }

describe('closedStoreLinkable', () => {
  it('every held incident before the closure: offered', () => {
    expect(closedStoreLinkable(CLOSED, ['2026-10-01', '2026-11-12'], picker)).toBe(true)
  })
  it('one incident after the closure: hidden', () => {
    expect(closedStoreLinkable(CLOSED, ['2026-10-01', '2026-11-14'], picker)).toBe(false)
    expect(closedStoreLinkable(CLOSED, ['2026-10-01', '2026-11-14'], server)).toBe(false)
  })
  it('no held incidents: hidden in the picker, allowed for the server', () => {
    expect(closedStoreLinkable(CLOSED, [], picker)).toBe(false)
    expect(closedStoreLinkable(CLOSED, [], server)).toBe(true)
  })
  it('the closure day itself is on or before: offered; the next day is not', () => {
    expect(closedStoreLinkable(CLOSED, ['2026-11-13'], picker)).toBe(true)
    expect(closedStoreLinkable(CLOSED, ['2026-11-14'], picker)).toBe(false)
  })
  it('compares PHT days, not UTC days', () => {
    // 2026-11-12T16:00Z is already the 13th in Manila
    expect(closedStoreLinkable('2026-11-12T16:00:00Z', ['2026-11-13'], picker)).toBe(true)
    expect(closedStoreLinkable('2026-11-12T15:59:00Z', ['2026-11-13'], picker)).toBe(false)
  })
  it('an unreadable incident day or closure date fails closed', () => {
    expect(closedStoreLinkable(CLOSED, ['2026-10-01', ''], picker)).toBe(false)
    expect(closedStoreLinkable('not a date', ['2026-10-01'], server)).toBe(false)
  })
})

describe('UNSENT_STATES', () => {
  // Mirrors what the post-link invalidation resets: everything but the locked / not-eligible states (uir_mcdo_sends.state check list).
  const ALL = ['received', 'held', 'skipped_repeat', 'skipped_franchise', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed']
  const NOT_WAITING = ['sent', 'skipped_duplicate', 'uncertain', 'not_eligible']
  it('counts failed, skipped_repeat, skipped_franchise and sending sends as waiting, and nothing locked', () => {
    expect([...UNSENT_STATES].sort()).toEqual(ALL.filter((s) => !NOT_WAITING.includes(s)).sort())
    for (const s of ['failed', 'skipped_repeat', 'skipped_franchise', 'sending']) expect(UNSENT_STATES).toContain(s)
  })
})

// One grouped read for many detachments (#2328). The fake answers by table + filters; `list` sees the filters `.in()` / `.is()` recorded.
describe('loadUnsentIncidentDaysByDetachment', () => {
  const uir = (id: string, over: Record<string, unknown>) => ({
    id, detachment_id: null, store_id: null, incident_date: '2026-11-01', when_text: null, filed_at: null, created_at: '2026-11-01T02:00:00Z', ...over,
  })

  it('puts own rows and via-store rows on the right detachment, and a UIR seen twice counts once', async () => {
    const admin = makeFakeAdmin({
      list: (table, f) => {
        if (table === 'stores') return { data: [{ id: 's-1', detachment_id: 'd-1' }, { id: 's-2', detachment_id: 'd-2' }], error: null }
        if (f['in:store_id']) return { data: [uir('u-via-1', { store_id: 's-1', incident_date: '2026-11-05' }), uir('u-via-2', { store_id: 's-2', incident_date: '2026-11-06' })], error: null }
        return { data: [uir('u-own-1', { detachment_id: 'd-1', incident_date: '2026-11-02' }), uir('u-own-1', { detachment_id: 'd-1', incident_date: '2026-11-02' })], error: null }
      },
    })
    const out = await loadUnsentIncidentDaysByDetachment(admin, ['d-1', 'd-2', 'd-3'])
    // Catches: a store's UIRs landing on the wrong post, or a double count of a UIR returned by two pages / reads.
    expect(out.get('d-1')?.sort()).toEqual(['2026-11-02', '2026-11-05'])
    expect(out.get('d-2')).toEqual(['2026-11-06'])
    expect(out.get('d-3')).toEqual([])
  })

  it('chunks every .in list: no request carries more than 100 ids, and every id is asked for', async () => {
    const ids = Array.from({ length: 230 }, (_, i) => `d-${i}`)
    const admin = makeFakeAdmin({
      list: (table) => table === 'stores' ? { data: ids.map((d, i) => ({ id: `s-${i}`, detachment_id: d })), error: null } : { data: [], error: null },
    })
    await loadUnsentIncidentDaysByDetachment(admin, ids)
    const inCalls = admin.calls.filter((c) => c.op === 'in' && (c.args[0] === 'detachment_id' || c.args[0] === 'store_id'))
    // Catches: a 100+ uuid .in() (the URL gets truncated and the read silently returns the wrong rows, h12).
    expect(inCalls.length).toBeGreaterThan(0)
    for (const c of inCalls) expect((c.args[1] as string[]).length).toBeLessThanOrEqual(100)
    const asked = (col: string) => new Set(inCalls.filter((c) => c.args[0] === col).flatMap((c) => c.args[1] as string[]))
    expect(asked('detachment_id').size).toBe(230)
    expect(asked('store_id').size).toBe(230)
  })

  it('makes a constant number of requests however many detachments are asked for', async () => {
    const admin = makeFakeAdmin({ list: () => ({ data: [], error: null }) })
    await loadUnsentIncidentDaysByDetachment(admin, Array.from({ length: 60 }, (_, i) => `d-${i}`))
    // Catches: a per-detachment loop (own read + stores read per id).
    expect(admin.calls.filter((c) => c.op === 'range').length).toBeLessThanOrEqual(4)
  })

  it('throws when any read fails (never reads as "no incidents")', async () => {
    const admin = makeFakeAdmin({ list: (table) => (table === 'stores' ? { data: null, error: { message: 'down' } } : { data: [], error: null }) })
    // Catches: a failed read treated as an empty list, which would let a closed store link past held reports.
    await expect(loadUnsentIncidentDaysByDetachment(admin, ['d-1'])).rejects.toThrow()
    const failOwn = makeFakeAdmin({ list: (table) => (table === 'guard_uirs' ? { data: null, error: { message: 'down' } } : { data: [], error: null }) })
    await expect(loadUnsentIncidentDays(failOwn, 'd-1')).rejects.toThrow()
  })

  it('the single-detachment wrapper answers from the same grouped read, and finds an upper-case id', async () => {
    const admin = makeFakeAdmin({
      list: (table) => (table === 'stores' ? { data: [], error: null } : { data: [uir('u-1', { detachment_id: 'abc-1', incident_date: '2026-11-03' })], error: null }),
    })
    // Catches: an upper-case id from the action missing the lower-case rows and reading as "nothing waiting" (a closed store would link).
    expect(await loadUnsentIncidentDays(admin, 'ABC-1')).toEqual(['2026-11-03'])
  })
})
