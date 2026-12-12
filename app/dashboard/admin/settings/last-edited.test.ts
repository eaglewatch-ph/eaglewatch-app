import { describe, it, expect } from 'vitest'
import { formatLastEdited } from './last-edited'

// inject a deterministic formatter so the test doesn't depend on Node ICU output
const fmt = (_iso: string) => 'Jun 24, 2026, 02:15 PM'

describe('formatLastEdited', () => {
  it('returns the not-edited fallback when there is no timestamp', () => {
    expect(formatLastEdited(null, 'Alex Cruz', fmt)).toBe('Not yet edited')
    expect(formatLastEdited(undefined, null, fmt)).toBe('Not yet edited')
  })
  it('formats date + by-name when both present', () => {
    expect(formatLastEdited('2026-06-24T06:15:00Z', 'Alex Cruz', fmt))
      .toBe('Last edited Jun 24, 2026, 02:15 PM by Alex Cruz')
  })
  it('omits the by-clause when the editor name is unknown', () => {
    expect(formatLastEdited('2026-06-24T06:15:00Z', null, fmt))
      .toBe('Last edited Jun 24, 2026, 02:15 PM')
  })
})
