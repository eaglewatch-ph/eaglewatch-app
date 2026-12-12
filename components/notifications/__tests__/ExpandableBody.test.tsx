import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { ExpandableBody } from '../ExpandableBody'

// jsdom has no ResizeObserver
class RO { observe() {} disconnect() {} unobserve() {} }
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO

describe('ExpandableBody', () => {
  it('preserves line breaks (whitespace-pre-line) so a list body (Ask-SAs digest, period digests) stays a list, and still clamps to 2 lines', () => {
    const text = 'Please confirm:\n• Alpha (day shift)\n• Beta (night shift)'
    const { container } = render(<ExpandableBody text={text} className="text-sm" />)
    const p = container.querySelector('p')!
    expect(p.textContent).toBe(text)
    expect(p.className).toContain('whitespace-pre-line')
    expect(p.className).toContain('line-clamp-2')
    expect(p.className).toContain('text-sm')
  })
})
