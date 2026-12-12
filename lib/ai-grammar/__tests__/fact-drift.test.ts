import { describe, it, expect } from 'vitest'
import { detectFactDrift } from '../fact-drift'

describe('detectFactDrift', () => {
  it('clean translation keeps numbers and names — no flags', () => {
    const r = detectFactDrift(
      'nakita ni SG Dela Cruz ang 2 pcs na shampoo sa aisle 3 around 2:15pm',
      'SG Dela Cruz saw 2 pieces of shampoo in Aisle 3 at around 2:15 PM.',
    )
    expect(r.flags).toEqual([])
  })
  it('flags a missing time / amount / plate digits', () => {
    const r = detectFactDrift('plate ABC 1234 at 10:40pm, loss P1,500', 'The plate was noted at night; there was a loss.')
    expect(r.flags).toContain('number_missing')
    expect(r.missingNumbers).toEqual(expect.arrayContaining(['1234', '10:40', '1,500']))
  })
  it('flags a missing mid-sentence proper noun, ignores sentence-start words and stop-words', () => {
    const r = detectFactDrift('Guard saw Mr Santos near Gate 2. Si guard ay tumawag', 'The guard saw someone near gate 2. The guard called.')
    expect(r.flags).toContain('name_missing')
    // 'Gate' is present in the suggestion as 'gate' (case-insensitive whole-word
    // match — see the name-check regression tests below), so only the two
    // genuinely-dropped names remain.
    expect(r.missingNames).toEqual(['Mr', 'Santos'])
  })
  it('flags a big length shift', () => {
    expect(detectFactDrift('a'.repeat(100), 'a'.repeat(40)).flags).toContain('length_shift')
    expect(detectFactDrift('a'.repeat(100), 'a'.repeat(190)).flags).toContain('length_shift')
    expect(detectFactDrift('a'.repeat(100), 'a'.repeat(90)).flags).not.toContain('length_shift')
  })

  // Regression: missingNumbers must compare against the SET of the
  // suggestion's whole digit runs, not do a substring search — a substring
  // search lets "2" hide inside "12" and "1234" hide inside "51234".
  it('flags a number that is a substring of a different suggestion number (2 -> 12)', () => {
    const r = detectFactDrift('recovered 2 pcs from the shelf', 'recovered 12 pieces from the shelf')
    expect(r.flags).toContain('number_missing')
    expect(r.missingNumbers).toContain('2')
  })
  it('flags a plate number that hides as a substring of a longer suggestion number', () => {
    const r = detectFactDrift('plate 1234 was noted', 'plate 51234 was noted')
    expect(r.flags).toContain('number_missing')
    expect(r.missingNumbers).toContain('1234')
  })
  it('does not flag a reformatted time that is unchanged as a number', () => {
    const r = detectFactDrift('seen around 2:15pm near the gate', 'seen around 2:15 PM near the gate')
    expect(r.flags).not.toContain('number_missing')
  })
  it('does not flag a paraphrased-but-present count', () => {
    const r = detectFactDrift('recovered 2 pcs from the shelf', 'recovered 2 pieces from the shelf')
    expect(r.flags).not.toContain('number_missing')
  })

  // Regression: the name check must compare on whole words, case-insensitively —
  // a case-sensitive substring search falsely flags a correctly lowercased
  // common role noun, and a bare substring search matches inside a longer word.
  it('does not flag a name token that was correctly lowercased as a common noun', () => {
    const r = detectFactDrift('the Guard saw the delivery', 'the guard saw the delivery')
    expect(r.flags).not.toContain('name_missing')
  })
  it('flags a genuinely missing name', () => {
    const r = detectFactDrift('saw Dela Cruz near the entrance', 'saw the man near the entrance')
    expect(r.flags).toContain('name_missing')
  })
  it('flags a name that only appears as a substring of a different word', () => {
    const r = detectFactDrift('saw Cruz near the entrance', 'saw Cruzado near the entrance')
    expect(r.flags).toContain('name_missing')
    expect(r.missingNames).toContain('Cruz')
  })
})
