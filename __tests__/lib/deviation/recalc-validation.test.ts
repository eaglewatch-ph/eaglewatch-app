import { describe, it, expect } from 'vitest'
import { validateRecalcInput } from '@/lib/deviation/recalc-validation'

const validUuid = '7d75657e-3edb-4c00-9af3-0df301f1981b'

describe('validateRecalcInput', () => {
  it('accepts a uuid + valid date range with from < to', () => {
    expect(validateRecalcInput(validUuid, '2026-04-20', '2026-05-22')).toEqual({ ok: true })
  })

  it('accepts from == to (single-day recalc)', () => {
    expect(validateRecalcInput(validUuid, '2026-05-22', '2026-05-22')).toEqual({ ok: true })
  })

  it('rejects a non-uuid detachment id', () => {
    expect(validateRecalcInput('not-a-uuid', '2026-04-20', '2026-05-22'))
      .toEqual({ error: 'Invalid detachment id.' })
  })

  it('rejects an empty detachment id', () => {
    expect(validateRecalcInput('', '2026-04-20', '2026-05-22'))
      .toEqual({ error: 'Invalid detachment id.' })
  })

  it('rejects a uuid with the wrong segment lengths', () => {
    // 8-4-4-4-12 is required — this is 8-4-4-4-11
    expect(validateRecalcInput('7d75657e-3edb-4c00-9af3-0df301f1981', '2026-04-20', '2026-05-22'))
      .toEqual({ error: 'Invalid detachment id.' })
  })

  it('rejects a malformed from date', () => {
    expect(validateRecalcInput(validUuid, '04/20/2026', '2026-05-22'))
      .toEqual({ error: 'Invalid date.' })
  })

  it('rejects a malformed to date', () => {
    expect(validateRecalcInput(validUuid, '2026-04-20', 'May 22 2026'))
      .toEqual({ error: 'Invalid date.' })
  })

  it('rejects when from is after to', () => {
    expect(validateRecalcInput(validUuid, '2026-05-22', '2026-04-20'))
      .toEqual({ error: 'From date must be on or before To date.' })
  })

  it('rejects an empty from date as malformed (not as range error)', () => {
    expect(validateRecalcInput(validUuid, '', '2026-05-22'))
      .toEqual({ error: 'Invalid date.' })
  })

  it('treats the date check as lexicographic string compare (ISO YYYY-MM-DD)', () => {
    // Documents the implementation: '2026-12-01' > '2026-02-15' lexicographically
    // because ISO 8601 dates sort correctly as strings. If someone refactors
    // this to numeric compare, this test still passes — it's a safety net.
    expect(validateRecalcInput(validUuid, '2026-02-15', '2026-12-01')).toEqual({ ok: true })
    expect(validateRecalcInput(validUuid, '2026-12-01', '2026-02-15'))
      .toEqual({ error: 'From date must be on or before To date.' })
  })
})
