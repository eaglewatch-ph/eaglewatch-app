// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { filenameFromDisposition } from './ChasePackButton'

const FALLBACK = '201-chase-pack.pdf'

describe('filenameFromDisposition', () => {
  it('takes the server filename so the ?types= suffix and date stamp survive', () => {
    expect(filenameFromDisposition('inline; filename="201-chase-pack-medical-2026-08-26.pdf"', FALLBACK))
      .toBe('201-chase-pack-medical-2026-08-26.pdf')
    // The route quotes it, but an unquoted header is legal too.
    expect(filenameFromDisposition('attachment; filename=201-chase-pack-2026-08-26.pdf', FALLBACK))
      .toBe('201-chase-pack-2026-08-26.pdf')
  })

  it('falls back when the header is absent or carries no filename', () => {
    expect(filenameFromDisposition(null, FALLBACK)).toBe(FALLBACK)
    expect(filenameFromDisposition('inline', FALLBACK)).toBe(FALLBACK)
    expect(filenameFromDisposition('inline; filename=""', FALLBACK)).toBe(FALLBACK)
  })

  it('never lets a header value walk out of the downloads folder', () => {
    // `a.download` is same-origin-only so this is defence in depth, not a live
    // hole — but the value reaches the filesystem, so it gets flattened.
    expect(filenameFromDisposition('inline; filename="../../../etc/passwd"', FALLBACK)).toBe('passwd')
    expect(filenameFromDisposition('inline; filename="..\\\\..\\\\evil.pdf"', FALLBACK)).toBe('evil.pdf')
  })
})
