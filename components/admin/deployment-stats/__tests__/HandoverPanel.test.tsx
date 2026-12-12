// @vitest-environment jsdom
// U6: the "Sheet → app handover" essay sits in a collapsed disclosure — a 44px-on-touch button that says
// whether it is open and which region it controls.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { HandoverPanel } from '../HandoverPanel'

afterEach(cleanup)

describe('HandoverPanel', () => {
  it('starts collapsed: the title and one line show, the essay is hidden', () => {
    render(<HandoverPanel />)
    expect(screen.getByRole('heading', { name: 'Sheet → app handover' })).toBeTruthy()
    const button = screen.getByRole('button', { name: /handover details/ })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    const body = document.getElementById(button.getAttribute('aria-controls')!)!
    expect(body.hidden).toBe(true)
    expect(body.textContent).toContain('The two eras overlap on only 4 days')
  })

  it('opens and closes the essay on a tap, keeping aria-expanded in step', () => {
    render(<HandoverPanel />)
    const button = screen.getByRole('button', { name: 'Read the handover details' })
    fireEvent.click(button)
    const body = document.getElementById(button.getAttribute('aria-controls')!)!
    expect(body.hidden).toBe(false)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(button.textContent).toBe('Hide the handover details')
    fireEvent.click(button)
    expect(body.hidden).toBe(true)
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('the toggle is a 44px touch target', () => {
    render(<HandoverPanel />)
    const button = screen.getByRole('button', { name: /handover details/ })
    for (const cls of TAP_MD.split(/\s+/)) expect(button.className).toContain(cls)
  })
})
