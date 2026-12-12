import { describe, expect, it } from 'vitest'
import {
  SIG_K,
  bottomKJaccard,
  composeDescription,
  extractNumbers,
  fingerprint,
  fnv1a32,
  minutesOfClock12,
  minutesOfHhmm,
  sameNumbers,
} from '../desc-sig'

// Failure caught: the browser and the server hash the same description differently (every loose match silently stops), a
// camera/time/amount difference is ignored (two different incidents merged), or boilerplate counts as evidence. Synthetic text only.

const TEXT =
  'Guard on duty noticed that CCTV camera 2 at the cashier area was not recording since 7:30 PM. Store manager informed and technician called to check the unit.'

describe('fingerprint', () => {
  it('is deterministic, signed 32-bit, ascending, unique and capped (browser and server share this one function)', () => {
    const a = fingerprint(TEXT)
    expect(fingerprint(TEXT)).toEqual(a)
    expect(a.sig.length).toBeGreaterThan(5)
    expect(a.sig.length).toBeLessThanOrEqual(SIG_K)
    expect([...a.sig].sort((x, y) => x - y)).toEqual(a.sig)
    expect(new Set(a.sig).size).toBe(a.sig.length)
    for (const h of a.sig) expect(Number.isInteger(h) && h >= -2147483648 && h <= 2147483647).toBe(true)
    // a hash with the high bit set is negative, never a 2^31+ number the integer[] column would refuse
    expect(fnv1a32('zzzz zzzz zzzz') | 0).toBe(fnv1a32('zzzz zzzz zzzz'))
    expect(a.sig.some((h) => h < 0)).toBe(true)
  })

  it('ignores case, punctuation, stop words and Taglish fillers', () => {
    const noisy = TEXT.toUpperCase().replace(/ /g, '  ,  ') + ' po naman'
    expect(bottomKJaccard(fingerprint(TEXT).sig, fingerprint(noisy).sig)).toBeGreaterThan(0.9)
  })

  it('gives an empty signature for empty, template and too-short text (never matches)', () => {
    for (const t of ['', null, undefined, 'N/A', 'same as above', 'see attached', 'camera down'])
      expect(fingerprint(t as string | null).sig).toEqual([])
    expect(bottomKJaccard([], fingerprint(TEXT).sig)).toBe(0)
  })

  it('scores unrelated text near zero and a copy of the text at 1', () => {
    const other = 'Customer shouted at the counter and threw a tray against the wall before leaving the dining area with companions'
    expect(bottomKJaccard(fingerprint(TEXT).sig, fingerprint(TEXT).sig)).toBe(1)
    expect(bottomKJaccard(fingerprint(TEXT).sig, fingerprint(other).sig)).toBeLessThan(0.1)
  })
})

describe('bottomKJaccard', () => {
  it('uses the k smallest hashes of the UNION, not of the intersection of two capped sets', () => {
    // a and b share only the two largest values; as capped sets of 4 they look identical-ish on their own, but the union's bottom 4
    // is {1,2,3,4} (all one-sided), so the score is 0, not 0.5.
    expect(bottomKJaccard([1, 2, 10, 11], [3, 4, 10, 11], 4)).toBe(0)
    expect(bottomKJaccard([1, 2, 3, 4], [1, 2, 3, 4], 4)).toBe(1)
    expect(bottomKJaccard([1, 2, 3, 4], [3, 4, 5, 6], 4)).toBe(0.5) // union bottom 4 = {1,2,3,4}; 3 and 4 are in both
  })
})

describe('extractNumbers', () => {
  it('normalises time formats (7pm, 7:30 PM, 19:00, 1900 hrs) to HH:MM', () => {
    expect(extractNumbers('at 7pm').nums).toEqual(['19:00'])
    expect(extractNumbers('at 7:30 PM').nums).toEqual(['19:30'])
    expect(extractNumbers('at 19:00').nums).toEqual(['19:00'])
    expect(extractNumbers('at 1900 hrs').nums).toEqual(['19:00'])
    // a bare 4-digit value without hrs/h keeps its number identity (it may be an amount or a reference)
    expect(extractNumbers('at 1900').nums).toEqual(['1900'])
  })

  // Failure caught: "15.00 pesos" and "1500 pesos" both read as the clock time 15:00, so two reports that differ only in the amount got
  // equal number sets and a perfect loose match (a distinct incident marked skipped_duplicate and never sent to McDo).
  it('keeps a dotted value without am/pm and a bare 4-digit value as amounts, so 15.00 and 1500 differ', () => {
    expect(extractNumbers('cash shortage of 15.00 pesos').nums).toEqual(['15'])
    expect(extractNumbers('cash shortage of 1500 pesos').nums).toEqual(['1500'])
    expect(sameNumbers(extractNumbers('cash shortage of 15.00 pesos').nums, extractNumbers('cash shortage of 1500 pesos').nums)).toBe(false)
    expect(extractNumbers('at 7.30pm').nums).toEqual(['19:30'])
  })

  // Failure caught: a number the stored format cannot hold was dropped from the set, so two reports that differ only in that number
  // (a transaction no.) got the same empty set and a perfect loose match.
  it('sets overflow for a number the format cannot represent (13 digits), so it never loose-matches', () => {
    expect(extractNumbers('transaction no. 1234567890123').overflow).toBe(true)
    expect(extractNumbers('transaction no. 123456789012').overflow).toBe(false)
  })

  it('keeps equipment numbers and amounts, stripping separators', () => {
    expect(extractNumbers('camera 2').nums).toEqual(['2'])
    expect(extractNumbers('lost 1,500.00 pesos and 25').nums).toEqual(['1500', '25'])
    expect(sameNumbers(extractNumbers('camera 1').nums, extractNumbers('camera 2').nums)).toBe(false)
  })

  // Failure caught: a dotted amount the clock reader rejects ("25.00" is not a time) was blanked before the amount pass, so two reports
  // that differ only in the amount got the same empty number set and a perfect loose match.
  it('keeps a decimal amount the clock reader rejects, so 25.00 and 99.00 differ', () => {
    expect(extractNumbers('cash shortage of 25.00 pesos').nums).toEqual(['25'])
    expect(extractNumbers('cash shortage of 99.00 pesos').nums).toEqual(['99'])
    expect(extractNumbers('short by 10.75 pesos').nums).toEqual(['10.75'])
    expect(sameNumbers(extractNumbers('shortage of 25.00 pesos').nums, extractNumbers('shortage of 99.00 pesos').nums)).toBe(false)
  })

  it('flags overflow past 32 distinct tokens', () => {
    const many = Array.from({ length: 40 }, (_, i) => `item ${i + 100}`).join(' ')
    expect(extractNumbers(many).overflow).toBe(true)
    expect(extractNumbers(many).nums.length).toBe(32)
  })

  it('treats one side with numbers and the other with none as different', () => {
    expect(sameNumbers(['2'], [])).toBe(false)
    expect(sameNumbers([], [])).toBe(true)
  })
})

describe('composeDescription and clock helpers', () => {
  it('joins what and how, dropping blanks and N/A, the way the sender fills the two answers', () => {
    expect(composeDescription('Camera down', 'Found at 7pm')).toBe('Camera down Found at 7pm')
    expect(composeDescription('N/A', ' ')).toBe('')
  })
  it('reads the form clock and the workbook clock in minutes', () => {
    expect(minutesOfClock12('7:30 PM')).toBe(19 * 60 + 30)
    expect(minutesOfClock12('12:05 AM')).toBe(5)
    expect(minutesOfHhmm('19:30')).toBe(19 * 60 + 30)
    expect(minutesOfHhmm('25:00')).toBeNull()
  })
})
