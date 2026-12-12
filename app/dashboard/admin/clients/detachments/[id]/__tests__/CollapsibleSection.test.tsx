import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import CollapsibleSection from '../CollapsibleSection'

afterEach(cleanup)

describe('CollapsibleSection', () => {
  it('is closed by default, shows title + summary, and the summary is a 44px tap target', () => {
    const { container } = render(
      <CollapsibleSection title="Ended lines (3)" summary="latest ended 2026-03-31"><p>inside</p></CollapsibleSection>)
    const details = container.querySelector('details')!
    expect(details.open).toBe(false)
    expect(screen.getByText('Ended lines (3)')).toBeInTheDocument()
    expect(screen.getByText('latest ended 2026-03-31')).toBeInTheDocument()
    expect(container.querySelector('summary')!.className).toContain('min-h-[44px]')
  })
  it('defaultOpen opens it', () => {
    const { container } = render(<CollapsibleSection title="t" summary="s" defaultOpen><p>x</p></CollapsibleSection>)
    expect(container.querySelector('details')!.open).toBe(true)
  })
  it('keeps closed content mounted, so a field inside the form is still posted', () => {
    const { container } = render(
      <form id="detachment-form">
        <CollapsibleSection title="t" summary="s"><input name="inside" defaultValue="kept" /></CollapsibleSection>
      </form>)
    expect(container.querySelector('details')!.open).toBe(false)
    expect(new FormData(container.querySelector('form')!).get('inside')).toBe('kept')
  })
})
