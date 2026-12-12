import { describe, it, expect } from 'vitest'
import { formatLastSent } from '@/lib/notifications/format-last-sent'

const NOW = Date.parse('2026-06-26T10:00:00.000Z')

describe('formatLastSent', () => {
  it('returns "Not yet sent" for null/empty/invalid', () => {
    expect(formatLastSent(null, NOW)).toBe('Not yet sent')
    expect(formatLastSent('', NOW)).toBe('Not yet sent')
    expect(formatLastSent('not-a-date', NOW)).toBe('Not yet sent')
  })
  it('formats minutes / hours / days with pluralization', () => {
    expect(formatLastSent('2026-06-26T09:59:30.000Z', NOW)).toBe('Just now')
    expect(formatLastSent('2026-06-26T09:59:00.000Z', NOW)).toBe('1 minute ago')
    expect(formatLastSent('2026-06-26T09:30:00.000Z', NOW)).toBe('30 minutes ago')
    expect(formatLastSent('2026-06-26T08:00:00.000Z', NOW)).toBe('2 hours ago')
    expect(formatLastSent('2026-06-23T10:00:00.000Z', NOW)).toBe('3 days ago')
    expect(formatLastSent('2026-06-25T10:00:00.000Z', NOW)).toBe('1 day ago')
  })
  it('clamps future timestamps to "Just now"', () => {
    expect(formatLastSent('2026-06-26T11:00:00.000Z', NOW)).toBe('Just now')
  })
})
