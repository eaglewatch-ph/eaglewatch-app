import { describe, it, expect } from 'vitest'
import { CANONICAL_INSTANT, fixWindowFilter } from '@/lib/sa-payroll/corrections/fix-window'

// CANONICAL_INSTANT decides which snapshot instants are subject to the query window; everything else is always fetched for the strict reader.
const re = new RegExp(CANONICAL_INSTANT)
const pad = (n: number, w = 2) => String(n).padStart(w, '0')

describe('CANONICAL_INSTANT', () => {
  it('accepts exactly the real calendar days: every day of every year 1996-2105 (leap years, century 2000 and non-leap 2100 included) is judged like a JS round trip', () => {
    for (let y = 1996; y <= 2105; y++) {
      for (let mo = 1; mo <= 13; mo++) {
        for (let d = 0; d <= 32; d++) {
          const s = `${pad(y, 4)}-${pad(mo)}-${pad(d)}T00:00:00.000Z`
          const real = Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s   // Feb 30 rolls over, so the round trip differs
          if (re.test(s) !== real) throw new Error(`${s}: regex ${re.test(s)} but real ${real}`)
        }
      }
    }
  })
  it('accepts exactly the real times of day (hour 00-23, minute/second 00-59) and only a 3-digit ms ending in Z', () => {
    for (let h = 0; h <= 25; h++) expect(re.test(`2026-05-01T${pad(h)}:00:00.000Z`), `hour ${h}`).toBe(h <= 23)
    for (let n = 0; n <= 61; n++) {
      expect(re.test(`2026-05-01T00:${pad(n)}:00.000Z`), `minute ${n}`).toBe(n <= 59)
      expect(re.test(`2026-05-01T00:00:${pad(n)}.000Z`), `second ${n}`).toBe(n <= 59)
    }
    for (const bad of ['2026-05-01T24:00:00.000Z', '2026-05-01T00:00:60.000Z', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00.00Z', '2026-05-01T00:00:00.0000Z', '2026-05-01T00:00:00.000+08:00', '2026-05-01 00:00:00.000Z', '2026-05-01T00:00:00.000z', ' 2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z ', '2026-05-01', 'garbage', '']) {
      expect(re.test(bad), bad).toBe(false)
    }
    expect(re.test('2026-05-01T23:59:59.999Z')).toBe(true)
  })
})

describe('fixWindowFilter', () => {
  it('always-fetches null and any non-canonical instant, and bounds only the canonical ones; the pattern is double-quoted for PostgREST', () => {
    const f = fixWindowFilter({ gteUtc: '2026-04-28T16:00:00.000Z', lteUtc: '2026-05-17T15:59:59.999Z' })
    expect(f).toBe([
      'target_snapshot->>submitted_at.is.null',
      `target_snapshot->>submitted_at.not.match."${CANONICAL_INSTANT}"`,
      'and(target_snapshot->>submitted_at.gte.2026-04-28T16:00:00.000Z,target_snapshot->>submitted_at.lte.2026-05-17T15:59:59.999Z)',
    ].join(','))
    expect(CANONICAL_INSTANT).not.toMatch(/[,"\\]/)   // nothing that would need escaping inside the quotes
  })
})
