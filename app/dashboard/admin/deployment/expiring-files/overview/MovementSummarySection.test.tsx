import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import MovementSummarySection from './MovementSummarySection'

afterEach(cleanup)

const DATA = {
  summary: { renewedGuards: 4, renewedClearedDocs: 6, newlyExpiredDocs: 3, newlyExpiredGuards: 2, netChange: -3, backlogGuards: 1, backlogDocs: 2, leftScope: 5, reconciliation: [] },
  currLabel: 'Dec 1', prevLabel: 'Nov 15',
} as unknown as Parameters<typeof MovementSummarySection>[0]['data']

describe('MovementSummarySection folded card', () => {
  beforeEach(() => {
    window.location.hash = ''
    Element.prototype.scrollIntoView = vi.fn()
  })
  const mount = () => render(
    <section id="movement">
      <MovementSummarySection data={DATA} pdfHref="/pdf" />
    </section>,
  )
  const toggle = () => screen.getByRole('button', { name: /Movement Summary/ })

  it('starts closed with the period line and the PDF link still in the header', () => {
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Guards renewed')).toBeNull()
    expect(screen.getByText(/Nov 15/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Download PDF' })).toBeTruthy()
  })

  // Catches: the jump-nav "Movement" chip landing on a folded card.
  it('opens when the page loads on #movement and on a later hashchange', async () => {
    window.location.hash = '#movement'
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Guards renewed')).toBeTruthy()
    cleanup()
    window.location.hash = ''
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      window.location.hash = '#movement'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
  })
})
