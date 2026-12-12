// __tests__/lib/sa-payroll/on-duty-now.test.ts
import { describe, it, expect } from 'vitest'
import { buildDutyLedger, type LedgerInput, type SoundoffInput } from '@/lib/sa-payroll/duty-ledger'
import { splitOnDutyNow } from '@/lib/sa-payroll/on-duty-now'

const SETTINGS = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }
const pht = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`).toISOString()
const so = (over: Partial<SoundoffInput> & { submittedAt: string; type: 'start' | 'end' }): SoundoffInput => ({
  status: 'on_duty', shift: 'DS', ...over,
})
const build = (soundoffs: SoundoffInput[], over: Partial<LedgerInput> = {}) =>
  buildDutyLedger({
    periodStart: '2026-06-16', periodEnd: '2026-06-30',
    soundoffs, activities: [], coverups: [], settings: SETTINGS, ...over,
  })

describe('splitOnDutyNow', () => {
  it('a recent last Start is on duty now: out of openDuties and the count', () => {
    const start = pht('2026-06-20', '07:02')
    const r = splitOnDutyNow(build([so({ id: 's1', submittedAt: start, type: 'start' })]), pht('2026-06-20', '08:02'))
    expect(r.onDutyNow).toEqual({ id: 's1', at: start, kind: 'unpaired_start', workDate: '2026-06-20' })
    expect(r.openDuties).toEqual([])
    expect(r.totals.openDutyCount).toBe(0)
  })

  it('a Start 24h or more old is a real open duty', () => {
    const start = pht('2026-06-20', '07:00')
    const r = splitOnDutyNow(build([so({ submittedAt: start, type: 'start' })]), pht('2026-06-21', '07:00'))
    expect(r.onDutyNow).toBeNull()
    expect(r.openDuties).toHaveLength(1)
    expect(r.totals.openDutyCount).toBe(1)
  })

  it('boundary: 23h59m59s is on duty, exactly 24h is not', () => {
    const start = '2026-06-20T00:00:00.000Z'
    const ledger = build([so({ submittedAt: start, type: 'start' })])
    expect(splitOnDutyNow(ledger, '2026-06-20T23:59:59.000Z').onDutyNow).not.toBeNull()
    expect(splitOnDutyNow(ledger, '2026-06-21T00:00:00.000Z').onDutyNow).toBeNull()
  })

  it('stray second Start within 24h: the first may be on duty, the stray stays a problem', () => {
    const s1 = pht('2026-06-20', '06:00')
    const s2 = pht('2026-06-20', '07:00')
    const r = splitOnDutyNow(
      build([so({ id: 'a', submittedAt: s1, type: 'start' }), so({ id: 'b', submittedAt: s2, type: 'start' })]),
      pht('2026-06-20', '08:00'),
    )
    expect(r.onDutyNow?.id).toBe('a')
    expect(r.openDuties.map((o) => o.id)).toEqual(['b'])
    expect(r.totals.openDutyCount).toBe(1)
  })

  // Deliberate decision (do not "fix" in duty-ledger.ts — the submit fingerprint
  // depends on it): with two Starts and no End, the engine keeps the FIRST as the
  // pairable open, because a later End pairs with it. When that first Start is over
  // 24h old it is not on duty now, and the stray second Start stays a real open duty
  // even though it is recent: a later End could not pair with the stray, so showing
  // it as "On duty now" would hide a broken record.
  it('two Starts, no End, second within 24h of the first: first stays the pairable open, the stray is not on duty now', () => {
    const first = pht('2026-06-19', '07:00')
    const stray = pht('2026-06-20', '06:59')
    const ledger = build([
      so({ id: 'first', submittedAt: first, type: 'start' }),
      so({ id: 'stray', submittedAt: stray, type: 'start' }),
    ])
    expect(ledger.openDuties[ledger.pairableOpenIdx].id).toBe('first')
    const r = splitOnDutyNow(ledger, pht('2026-06-20', '08:00'))
    expect(r.onDutyNow).toBeNull()
    expect(r.totals.openDutyCount).toBe(2)
    expect(r.openDuties.map((o) => o.id).sort()).toEqual(['first', 'stray'])
  })

  it('a Start that already paired is not on duty; an older Start flushed by a newer one stays a problem', () => {
    const r = splitOnDutyNow(
      build([
        so({ id: 'old', submittedAt: pht('2026-06-17', '06:00'), type: 'start' }),
        so({ id: 'new', submittedAt: pht('2026-06-20', '06:00'), type: 'start' }),
      ]),
      pht('2026-06-20', '09:00'),
    )
    expect(r.onDutyNow?.id).toBe('new')
    expect(r.openDuties.map((o) => o.id)).toEqual(['old'])
  })

  it('an orphan End is never on duty now', () => {
    const r = splitOnDutyNow(build([so({ id: 'e', submittedAt: pht('2026-06-20', '07:00'), type: 'end' })]), pht('2026-06-20', '08:00'))
    expect(r.onDutyNow).toBeNull()
    expect(r.openDuties).toHaveLength(1)
    expect(r.openDuties[0].kind).toBe('orphan_end')
  })

  it('a late End (>24h) breaks both sides: nothing is on duty', () => {
    const r = splitOnDutyNow(
      build([
        so({ submittedAt: pht('2026-06-20', '06:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-21', '07:00'), type: 'end' }),
      ]),
      pht('2026-06-21', '08:00'),
    )
    expect(r.onDutyNow).toBeNull()
    expect(r.openDuties).toHaveLength(2)
  })

  it('PHT midnight crossing: a 10 PM Start is still on duty at 6 AM PHT the next day', () => {
    const r = splitOnDutyNow(
      build([so({ submittedAt: pht('2026-06-20', '22:00'), type: 'start', shift: 'NS' })]),
      pht('2026-06-21', '06:00'),
    )
    expect(r.onDutyNow?.workDate).toBe('2026-06-20')
    expect(r.totals.openDutyCount).toBe(0)
  })

  it('a last Start outside the period is not reported (the engine clips it)', () => {
    const r = splitOnDutyNow(
      build([so({ submittedAt: pht('2026-07-01', '07:00'), type: 'start' })]),
      pht('2026-07-01', '08:00'),
    )
    expect(r.onDutyNow).toBeNull()
    expect(r.openDuties).toEqual([])
  })

  it('leaves the rest of the summary alone and does not mutate the input', () => {
    const ledger = build([
      so({ submittedAt: pht('2026-06-18', '06:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-18', '18:00'), type: 'end' }),
      so({ submittedAt: pht('2026-06-20', '07:00'), type: 'start' }),
    ])
    const before = JSON.stringify(ledger)
    const r = splitOnDutyNow(ledger, pht('2026-06-20', '08:00'))
    expect(JSON.stringify(ledger)).toBe(before)
    expect(r.duties).toEqual(ledger.duties)
    expect(r.totals.workedMins).toBe(ledger.totals.workedMins)
    expect(ledger.totals.openDutyCount).toBe(1)
  })
})
