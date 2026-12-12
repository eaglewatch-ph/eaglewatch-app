// @vitest-environment jsdom
// The shared "Select / Done selecting" header button: label + aria-pressed follow
// bulkMode, a click reports the NEGATED value, and each variant keeps the classes
// of the page-local button it replaced.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen } from '@testing-library/react'
import BulkSelectToggle, { type BulkSelectToggleVariant } from '../BulkSelectToggle'

afterEach(cleanup)

describe('BulkSelectToggle', () => {
  it('off: reads "Select", aria-pressed=false, click asks for true', () => {
    const onChange = vi.fn()
    render(<BulkSelectToggle bulkMode={false} onBulkModeChange={onChange} />)
    const btn = screen.getByRole('button', { name: 'Select' })
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    expect(btn.getAttribute('type')).toBe('button')
    fireEvent.click(btn)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('on: reads "Done selecting", aria-pressed=true, click asks for false', () => {
    const onChange = vi.fn()
    render(<BulkSelectToggle bulkMode onBulkModeChange={onChange} />)
    const btn = screen.getByRole('button', { name: 'Done selecting' })
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(btn)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(false)
  })

  const cases: Array<[BulkSelectToggleVariant, string[], string[]]> = [
    ['default', ['text-sm', 'rounded-md', 'text-gray-700'], ['font-medium', 'text-xs']],
    ['medium', ['text-sm', 'font-medium', 'transition-colors', 'text-gray-700'], ['text-xs']],
    ['compact', ['text-xs', 'rounded', 'font-medium', 'text-gray-600'], ['text-sm', 'rounded-md']],
    ['outline', ['border', 'bg-background'], ['bg-gray-900']],
  ]
  it.each(cases)('%s variant (off) renders its own classes', (variant, has, lacks) => {
    render(<BulkSelectToggle bulkMode={false} onBulkModeChange={() => {}} variant={variant} />)
    const cls = screen.getByRole('button').className.split(/\s+/)
    for (const c of has) expect(cls).toContain(c)
    for (const c of lacks) expect(cls).not.toContain(c)
    expect(cls).toContain('min-h-[44px]') // TAP_MD on every variant
  })

  it.each(['default', 'medium', 'compact'] as const)('%s variant (on) turns dark', (variant) => {
    render(<BulkSelectToggle bulkMode onBulkModeChange={() => {}} variant={variant} />)
    const cls = screen.getByRole('button').className.split(/\s+/)
    expect(cls).toContain('bg-gray-900')
    expect(cls).toContain('text-white')
  })

  it('className is appended last and wins over TAP_MD (md:min-h-[36px])', () => {
    render(<BulkSelectToggle bulkMode={false} onBulkModeChange={() => {}} variant="compact" className="md:min-h-[36px]" />)
    const cls = screen.getByRole('button').className.split(/\s+/)
    expect(cls).toContain('md:min-h-[36px]')
    expect(cls).not.toContain('md:min-h-0')
  })
})
