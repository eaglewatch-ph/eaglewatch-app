// components/ui/DaysActivePopover.test.ts
//
// formatDaysActive is the label on the Days active trigger AND on a proposal
// card's collapsed summary line, so its width is load-bearing: the spelled-out
// six-day set overflowed the phone layout's column and painted under the
// control beside it. These cases pin both the wording and the collapsing.

import { describe, it, expect } from 'vitest'
import { formatDaysActive } from './DaysActivePopover'

const MON = 'monday', TUE = 'tuesday', WED = 'wednesday', THU = 'thursday'
const FRI = 'friday', SAT = 'saturday', SUN = 'sunday'
const ALL = [MON, TUE, WED, THU, FRI, SAT, SUN]

describe('formatDaysActive', () => {
  it('names the three whole-set cases rather than listing them', () => {
    expect(formatDaysActive(ALL)).toBe('Daily')
    expect(formatDaysActive([MON, TUE, WED, THU, FRI])).toBe('Weekdays')
    expect(formatDaysActive([SAT, SUN])).toBe('Weekends')
  })

  it('warns when a post is active on no day at all', () => {
    // A post with no days is hidden from the DAR entirely — the label is the
    // only place that says so before submission.
    expect(formatDaysActive([])).toBe('⚠ No days')
  })

  it('collapses a run of three or more into a range', () => {
    // The case that overflowed: 'Mon, Tue, Wed, Thu, Fri, Sat' is 28 chars.
    expect(formatDaysActive([MON, TUE, WED, THU, FRI, SAT])).toBe('Mon–Sat')
    expect(formatDaysActive([MON, TUE, WED])).toBe('Mon–Wed')
    expect(formatDaysActive([WED, THU, FRI, SAT, SUN])).toBe('Wed–Sun')
  })

  it('lists a run of one or two instead of ranging it', () => {
    expect(formatDaysActive([MON, TUE])).toBe('Mon, Tue')
    expect(formatDaysActive([WED])).toBe('Wed')
  })

  it('joins several runs, ranging only the long ones', () => {
    expect(formatDaysActive([MON, TUE, WED, FRI])).toBe('Mon–Wed, Fri')
    expect(formatDaysActive([MON, WED, FRI])).toBe('Mon, Wed, Fri')
    expect(formatDaysActive([MON, TUE, THU, FRI, SAT])).toBe('Mon, Tue, Thu–Sat')
  })

  it('does not wrap a run around the end of the week', () => {
    // A week reads Monday to Sunday; Sun+Mon is two runs, not one.
    expect(formatDaysActive([SUN, MON])).toBe('Mon, Sun')
    expect(formatDaysActive([SAT, SUN, MON])).toBe('Mon, Sat, Sun')
  })

  it('is order-independent — the caller\'s array order never leaks out', () => {
    expect(formatDaysActive([SAT, WED, MON, TUE, THU, FRI])).toBe('Mon–Sat')
  })
})
