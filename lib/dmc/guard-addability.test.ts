import { describe, it, expect } from 'vitest'
import { classifyDmcAddability, formatOutSpellTag, type AddabilityInput } from './guard-addability'

// A representative payroll period.
const periodStart = '2026-07-16'
const periodEnd = '2026-07-31'

function classify(over: Partial<AddabilityInput>) {
  return classifyDmcAddability({
    status: 'on_vacation_leave',
    spell: null,
    periodStart,
    periodEnd,
    ...over,
  })
}

describe('classifyDmcAddability', () => {
  it('treats on_duty and borrowed as always addable, no dates needed', () => {
    expect(classify({ status: 'on_duty' })).toBe('on_duty')
    expect(classify({ status: 'borrowed' })).toBe('on_duty')
  })

  describe('worked, then left', () => {
    it('is addable when the out-spell starts after the period began', () => {
      // Worked Jul 16-23, went on VL Jul 24 with no return date yet.
      expect(classify({
        spell: { effectiveDate: '2026-07-24', expectedReturn: null },
      })).toBe('addable')
    })

    it('is addable when the spell starts on the last day of the period', () => {
      expect(classify({
        spell: { effectiveDate: periodEnd, expectedReturn: null },
      })).toBe('addable')
    })

    it('is addable when the spell starts entirely after the period', () => {
      // Status is set today for a leave beginning next period; the guard was
      // on duty for every day of THIS period.
      expect(classify({
        spell: { effectiveDate: '2026-08-05', expectedReturn: '2026-08-20' },
      })).toBe('addable')
    })

    it('is NOT addable when the spell starts exactly on the period start', () => {
      // Out from day one — no duty rendered inside the period.
      expect(classify({
        spell: { effectiveDate: periodStart, expectedReturn: null },
      })).toBe('blanketed')
    })
  })

  describe('returns mid-period', () => {
    it('is addable when the guard is back before the period ends', () => {
      // On leave since June, back Jul 20 — worked Jul 20-31.
      expect(classify({
        spell: { effectiveDate: '2026-06-30', expectedReturn: '2026-07-20' },
      })).toBe('addable')
    })

    it('is addable when the return lands exactly on the period end', () => {
      expect(classify({
        spell: { effectiveDate: '2026-06-30', expectedReturn: periodEnd },
      })).toBe('addable')
    })

    it('is addable for a stale out-status whose return already passed', () => {
      // Due back Jul 1 but status never flipped to on_duty (the Overdue
      // Out-Guards anomaly cohort). They were at a post all period.
      expect(classify({
        spell: { effectiveDate: '2026-06-01', expectedReturn: '2026-07-01' },
      })).toBe('addable')
    })

    it('is NOT addable when the return falls after the period ends', () => {
      expect(classify({
        spell: { effectiveDate: '2026-06-30', expectedReturn: '2026-08-01' },
      })).toBe('blanketed')
    })
  })

  describe('blanketing the whole period', () => {
    it('is not addable when out since before the period with no return date', () => {
      expect(classify({
        spell: { effectiveDate: '2026-07-11', expectedReturn: null },
      })).toBe('blanketed')
    })

    it('is not addable when the spell fully encloses the period', () => {
      // On maternity leave Jul 11 → Oct 11: never at a post this period.
      expect(classify({
        spell: { effectiveDate: '2026-07-11', expectedReturn: '2026-10-11' },
      })).toBe('blanketed')
    })

  })

  // Hiding a guard requires positive evidence that their spell covered the
  // whole period. 42 of ~100 production out-guards have an out-status with no
  // movement row at all; defaulting those to hidden would recreate the exact
  // "guard vanishes from the picker" bug this module fixes.
  describe('unknown start date is addable, not hidden', () => {
    it('is addable for a status-only out-guard with no movement row', () => {
      expect(classify({ spell: null })).toBe('addable')
    })

    it('is addable when the movement row carries neither date', () => {
      expect(classify({
        spell: { effectiveDate: null, expectedReturn: null },
      })).toBe('addable')
    })

    it('is addable when only a late return date is known', () => {
      // Due back after the period ends, but with no recorded start we cannot
      // show they were out when the period began.
      expect(classify({
        spell: { effectiveDate: null, expectedReturn: '2026-10-11' },
      })).toBe('addable')
    })
  })

  describe('applies to every out-status, not just the eight leave types', () => {
    const midPeriodSpell = { effectiveDate: '2026-07-24', expectedReturn: null }
    const blanketSpell = { effectiveDate: '2026-07-01', expectedReturn: '2026-09-01' }

    // The owner decision this PR implements: a guard suspended (or gone AWOL)
    // mid-period rendered real duty beforehand, exactly like one who went on
    // leave mid-period.
    for (const status of [
      'suspended', 'under_investigation',
      'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
    ]) {
      it(`${status}: addable when it starts mid-period, blanketed when it covers it`, () => {
        expect(classify({ status, spell: midPeriodSpell })).toBe('addable')
        expect(classify({ status, spell: blanketSpell })).toBe('blanketed')
      })
    }
  })

  describe('statuses outside the tracked sets', () => {
    // The pool query never returns these; the classifier defaults them closed
    // rather than trusting the caller to have filtered correctly.
    it('defaults permanent-out and in-process statuses to blanketed', () => {
      const spell = { effectiveDate: '2026-07-24', expectedReturn: null }
      expect(classify({ status: 'resigned', spell })).toBe('blanketed')
      expect(classify({ status: 'dismissed', spell })).toBe('blanketed')
      expect(classify({ status: 'new_guard', spell })).toBe('blanketed')
      expect(classify({ status: 'reserve', spell })).toBe('blanketed')
      expect(classify({ status: null, spell })).toBe('blanketed')
    })
  })
})

describe('formatOutSpellTag', () => {
  it('prefixes the eight leave statuses with "On"', () => {
    expect(formatOutSpellTag('on_vacation_leave', { effectiveDate: '2026-07-24', expectedReturn: null }))
      .toBe('On Vacation Leave since Jul 24')
  })

  it('renders the full blanketed explanation with the expected return', () => {
    expect(formatOutSpellTag('on_maternity_leave', { effectiveDate: '2026-07-11', expectedReturn: '2026-10-11' }))
      .toBe('On Maternity Leave since Jul 11 · expected back Oct 11')
  })

  it('drops the "On" prefix for discipline and AWOL statuses', () => {
    expect(formatOutSpellTag('suspended', { effectiveDate: '2026-07-24', expectedReturn: null }))
      .toBe('Suspension since Jul 24')
    expect(formatOutSpellTag('awol_unverified', { effectiveDate: '2026-07-24', expectedReturn: null }))
      .toBe('AWOL (Unverified) since Jul 24')
    expect(formatOutSpellTag('under_investigation', { effectiveDate: '2026-07-02', expectedReturn: '2026-07-30' }))
      .toBe('Under Investigation since Jul 2 · expected back Jul 30')
  })

  it('degrades gracefully when the movement row has no dates', () => {
    expect(formatOutSpellTag('suspended', null)).toBe('Suspension')
    expect(formatOutSpellTag('on_sick_leave', { effectiveDate: null, expectedReturn: '2026-07-20' }))
      .toBe('On Sick Leave · expected back Jul 20')
  })

  it('returns null for on-duty guards, who carry no tag', () => {
    expect(formatOutSpellTag('on_duty', null)).toBeNull()
    expect(formatOutSpellTag('borrowed', null)).toBeNull()
    expect(formatOutSpellTag(null, null)).toBeNull()
  })
})
