import { describe, it, expect } from 'vitest'
import {
  computeProposalPricing,
  formatPeso,
  parseRateParam,
  parseGuardsParam,
  stampProposalSent,
  proposalSentAt,
  slugifyCompany,
} from '@/lib/website-leads/proposal'

// ---------------------------------------------------------------------------
// computeProposalPricing
// ---------------------------------------------------------------------------
describe('computeProposalPricing', () => {
  it('happy path: rate 7000, guards 5 → monthly 35000, annual 420000', () => {
    const p = computeProposalPricing({ ratePerGuard: 7000, guards: 5 })
    expect(p).not.toBeNull()
    expect(p!.ratePerGuard).toBe(7000)
    expect(p!.guards).toBe(5)
    expect(p!.monthlyTotal).toBe(35000)
    expect(p!.annualTotal).toBe(420000)
  })

  it('annual === monthly * 12 for integer inputs', () => {
    const p = computeProposalPricing({ ratePerGuard: 6500, guards: 3 })
    expect(p).not.toBeNull()
    expect(p!.monthlyTotal).toBe(19500)
    expect(p!.annualTotal).toBe(234000)
  })

  it('returns null when ratePerGuard is null', () => {
    expect(computeProposalPricing({ ratePerGuard: null, guards: 5 })).toBeNull()
  })

  it('returns null when ratePerGuard is undefined', () => {
    expect(computeProposalPricing({ ratePerGuard: undefined, guards: 5 })).toBeNull()
  })

  it('returns null when ratePerGuard is 0', () => {
    expect(computeProposalPricing({ ratePerGuard: 0, guards: 5 })).toBeNull()
  })

  it('returns null when ratePerGuard is negative', () => {
    expect(computeProposalPricing({ ratePerGuard: -500, guards: 5 })).toBeNull()
  })

  it('returns null when ratePerGuard is NaN', () => {
    expect(computeProposalPricing({ ratePerGuard: NaN, guards: 5 })).toBeNull()
  })

  it('returns null when ratePerGuard is Infinity', () => {
    expect(computeProposalPricing({ ratePerGuard: Infinity, guards: 5 })).toBeNull()
  })

  it('rounds guards 5.6 → 6', () => {
    const p = computeProposalPricing({ ratePerGuard: 7000, guards: 5.6 })
    expect(p).not.toBeNull()
    expect(p!.guards).toBe(6)
    expect(p!.monthlyTotal).toBe(42000)
  })

  it('rounds guards 5.4 → 5', () => {
    const p = computeProposalPricing({ ratePerGuard: 7000, guards: 5.4 })
    expect(p).not.toBeNull()
    expect(p!.guards).toBe(5)
    expect(p!.monthlyTotal).toBe(35000)
  })

  it('clamps guards -3 → 0 → returns null (0 guards is meaningless)', () => {
    expect(computeProposalPricing({ ratePerGuard: 7000, guards: -3 })).toBeNull()
  })

  it('returns null when guards is null', () => {
    expect(computeProposalPricing({ ratePerGuard: 7000, guards: null })).toBeNull()
  })

  it('returns null when guards is undefined', () => {
    expect(computeProposalPricing({ ratePerGuard: 7000, guards: undefined })).toBeNull()
  })

  it('rounds fractional rate to 2 decimals in output', () => {
    // rate 7000.555, guards 1 → monthlyTotal = 7000.56 (rounded to 2dp)
    const p = computeProposalPricing({ ratePerGuard: 7000.555, guards: 1 })
    expect(p).not.toBeNull()
    expect(p!.ratePerGuard).toBe(7000.56)
    expect(p!.monthlyTotal).toBe(7000.56)
  })

  it('avoids float drift on monthly total (2-decimal rounding)', () => {
    // 6666.67 * 3 = 20000.01 without rounding precaution
    const p = computeProposalPricing({ ratePerGuard: 6666.67, guards: 3 })
    expect(p).not.toBeNull()
    // monthlyTotal must be exactly representable to 2dp
    expect(Number.isFinite(p!.monthlyTotal)).toBe(true)
    expect(p!.monthlyTotal).toBe(20000.01)
  })

  it('annual = round(monthly * 12), independent of float drift', () => {
    const p = computeProposalPricing({ ratePerGuard: 6666.67, guards: 3 })
    expect(p!.monthlyTotal).toBe(20000.01)
    expect(p!.annualTotal).toBe(240000.12)
  })

  it('echoes back normalized ratePerGuard (2dp) and guards (integer)', () => {
    const p = computeProposalPricing({ ratePerGuard: 7500.1, guards: 4.9 })
    expect(p).not.toBeNull()
    expect(p!.ratePerGuard).toBe(7500.1)  // already 1dp, echo unchanged
    expect(p!.guards).toBe(5)              // 4.9 → round → 5
  })
})

// ---------------------------------------------------------------------------
// formatPeso
// ---------------------------------------------------------------------------
describe('formatPeso', () => {
  it('formats a round amount with thousands grouping and 2 decimals', () => {
    const formatted = formatPeso(35000)
    // Assert digits + grouping present
    expect(formatted).toMatch(/35,000/)
    expect(formatted).toMatch(/\.00/)
    // Currency marker: PHP or ₱ (Node ICU varies)
    expect(formatted).toMatch(/₱|PHP/)
  })

  it('formats a small amount correctly', () => {
    const formatted = formatPeso(1234.5)
    expect(formatted).toMatch(/1,234/)
    expect(formatted).toMatch(/\.50/)
    expect(formatted).toMatch(/₱|PHP/)
  })

  it('formats zero correctly', () => {
    const formatted = formatPeso(0)
    expect(formatted).toMatch(/0\.00/)
    expect(formatted).toMatch(/₱|PHP/)
  })
})

// ---------------------------------------------------------------------------
// parseRateParam
// ---------------------------------------------------------------------------
describe('parseRateParam', () => {
  it('"7000" → 7000', () => {
    expect(parseRateParam('7000')).toBe(7000)
  })

  it('"7,000" → 7000 (commas stripped)', () => {
    expect(parseRateParam('7,000')).toBe(7000)
  })

  it('"₱7,000" → 7000 (₱ + commas stripped)', () => {
    expect(parseRateParam('₱7,000')).toBe(7000)
  })

  it('" 7000 " → 7000 (whitespace stripped)', () => {
    expect(parseRateParam(' 7000 ')).toBe(7000)
  })

  it('"P7000" → 7000 (leading P stripped)', () => {
    expect(parseRateParam('P7000')).toBe(7000)
  })

  it('"" → null', () => {
    expect(parseRateParam('')).toBeNull()
  })

  it('null → null', () => {
    expect(parseRateParam(null)).toBeNull()
  })

  it('undefined → null', () => {
    expect(parseRateParam(undefined)).toBeNull()
  })

  it('"abc" → null', () => {
    expect(parseRateParam('abc')).toBeNull()
  })

  it('"-5" → null (negative not allowed)', () => {
    expect(parseRateParam('-5')).toBeNull()
  })

  it('"0" → null (zero not a positive rate)', () => {
    expect(parseRateParam('0')).toBeNull()
  })

  it('"6500.50" → 6500.5', () => {
    expect(parseRateParam('6500.50')).toBe(6500.5)
  })

  it('"7P000" → null (P is not a leading prefix here)', () => {
    expect(parseRateParam('7P000')).toBeNull()
  })

  it('"7,P00" → null (P mid-string is not a currency prefix)', () => {
    expect(parseRateParam('7,P00')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// parseGuardsParam
// ---------------------------------------------------------------------------
describe('parseGuardsParam', () => {
  it('"5" with no fallback → 5', () => {
    expect(parseGuardsParam('5', null)).toBe(5)
  })

  it('missing raw with fallback 8 → 8', () => {
    expect(parseGuardsParam(null, 8)).toBe(8)
  })

  it('"3.7" → 4 (rounds up)', () => {
    expect(parseGuardsParam('3.7', null)).toBe(4)
  })

  it('"3.2" → 3 (rounds down)', () => {
    expect(parseGuardsParam('3.2', null)).toBe(3)
  })

  it('invalid raw with null fallback → null', () => {
    expect(parseGuardsParam('abc', null)).toBeNull()
  })

  it('undefined raw with null fallback → null', () => {
    expect(parseGuardsParam(undefined, null)).toBeNull()
  })

  it('negative raw "-3" → 0 (clamped)', () => {
    // The spec says clamp >= 0; -3 clamps to 0 which the caller will treat as meaningless
    // but parseGuardsParam returns 0 (not null) — null is returned when neither yields a value
    expect(parseGuardsParam('-3', null)).toBe(0)
  })

  it('fallback 5.6 → 6 (rounds)', () => {
    expect(parseGuardsParam(null, 5.6)).toBe(6)
  })

  it('fallback -3 → 0 (clamped)', () => {
    expect(parseGuardsParam(null, -3)).toBe(0)
  })

  it('raw "0" → 0', () => {
    expect(parseGuardsParam('0', null)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// stampProposalSent + proposalSentAt
// ---------------------------------------------------------------------------
describe('proposal-sent breadcrumb', () => {
  const ISO = '2026-06-17T10:00:00.000Z'
  const ISO2 = '2026-06-18T09:00:00.000Z'

  it('stamps proposal_sent_at and preserves existing meta keys', () => {
    const next = stampProposalSent({ a: 1 }, ISO)
    expect(next).toMatchObject({ a: 1, proposal_sent_at: ISO })
  })

  it('handles null meta (starts from empty object)', () => {
    const next = stampProposalSent(null, ISO)
    expect(next).toMatchObject({ proposal_sent_at: ISO })
  })

  it('handles undefined meta', () => {
    const next = stampProposalSent(undefined, ISO)
    expect(next).toMatchObject({ proposal_sent_at: ISO })
  })

  it('overwrites an existing proposal_sent_at (re-send updates timestamp)', () => {
    const first = stampProposalSent({}, ISO)
    const second = stampProposalSent(first, ISO2)
    expect(second.proposal_sent_at).toBe(ISO2)
  })

  it('does not mutate the original meta object', () => {
    const original = { x: 42 }
    stampProposalSent(original, ISO)
    expect((original as Record<string, unknown>).proposal_sent_at).toBeUndefined()
  })

  describe('proposalSentAt', () => {
    it('reads proposal_sent_at string back from meta', () => {
      const meta = stampProposalSent({}, ISO)
      expect(proposalSentAt(meta)).toBe(ISO)
    })

    it('returns null when proposal_sent_at is absent', () => {
      expect(proposalSentAt({ other: 'key' })).toBeNull()
    })

    it('returns null for null meta', () => {
      expect(proposalSentAt(null)).toBeNull()
    })

    it('returns null for undefined meta', () => {
      expect(proposalSentAt(undefined)).toBeNull()
    })

    it('returns null when proposal_sent_at is not a string (type guard)', () => {
      expect(proposalSentAt({ proposal_sent_at: 12345 })).toBeNull()
    })
  })
})

// ---------------------------------------------------------------------------
// slugifyCompany
// ---------------------------------------------------------------------------
describe('slugifyCompany', () => {
  it('lowercases and keeps alphanumerics as-is', () => {
    expect(slugifyCompany('Acme Corp')).toBe('acme-corp')
  })

  it('converts punctuation and spaces to single dashes', () => {
    expect(slugifyCompany('Foo & Bar, Inc.')).toBe('foo-bar-inc')
  })

  it('trims leading and trailing dashes', () => {
    expect(slugifyCompany('  -- Hello --  ')).toBe('hello')
  })

  it('returns "proposal" for empty string', () => {
    expect(slugifyCompany('')).toBe('proposal')
  })

  it('returns "proposal" for null', () => {
    expect(slugifyCompany(null)).toBe('proposal')
  })

  it('returns "proposal" for undefined', () => {
    expect(slugifyCompany(undefined)).toBe('proposal')
  })

  it('caps output at 80 chars and removes any trailing dash from the cut', () => {
    // 85 'a' chars → slice to 80 → no trailing dash, exactly 80 chars
    const long = 'a'.repeat(85)
    const result = slugifyCompany(long)
    expect(result.length).toBe(80)
    expect(result).not.toMatch(/-$/)
  })

  it('removes trailing dash introduced by the 80-char cap', () => {
    // 79 'a' chars + '-' + 5 'b' chars → after slug transform: "aaa…a-bbbbb" (85 chars)
    // slice(0,80) cuts to "aaa…a-" → trailing dash cleaned → 79 'a' chars
    const name = 'a'.repeat(79) + '-bbbbb'
    const result = slugifyCompany(name)
    expect(result).not.toMatch(/-$/)
    expect(result.length).toBeLessThanOrEqual(80)
  })
})
