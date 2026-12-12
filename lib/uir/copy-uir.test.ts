import { describe, it, expect } from 'vitest'
import { uirPdfHref } from './copy-uir'

describe('uirPdfHref', () => {
  it('builds the API route path for a UIR id', () => {
    expect(uirPdfHref('abc-123')).toBe('/api/uir/abc-123/pdf')
  })
})
