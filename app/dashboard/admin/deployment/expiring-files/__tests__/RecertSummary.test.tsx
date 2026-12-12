import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { RecertHeaderChip, TrainingTabBadge, type RecertSummary } from '../RecertSummary'

afterEach(cleanup)

const summary = (overdue: number, dueSoon: number): RecertSummary => ({ overdue, dueSoon, href: '/dashboard/admin/training/refreshers?det=d1' })

async function renderBoth(p: Promise<RecertSummary | null> | null) {
  await act(async () => {
    render(<><RecertHeaderChip summary={p} /><TrainingTabBadge summary={p} /></>)
  })
}

describe('recert summary (streamed as a promise)', () => {
  it('shows a width-holding placeholder while the count is pending, then the chip and tab badge', async () => {
    let resolve!: (v: RecertSummary | null) => void
    const p = new Promise<RecertSummary | null>((r) => { resolve = r })
    await renderBoth(p)
    expect(screen.getAllByRole('status', { name: 'Loading re-certification counts' })).toHaveLength(1)
    expect(screen.queryByText('Re-certifications:', { selector: 'span.text-muted-foreground' })).toBeNull()

    await act(async () => { resolve(summary(3, 4)) })
    const link = screen.getByRole('link')
    expect(link.getAttribute('href')).toBe('/dashboard/admin/training/refreshers?det=d1')
    expect(link.textContent).toBe('Re-certifications:3 overdue·4 due soon→')
    expect(screen.getByText('3 overdue').className).toContain('text-red-600')
    expect(screen.getByText('4 due soon').className).toContain('text-amber-600')
    expect(screen.getByText('7').getAttribute('data-slot')).toBe('tab-count') // tab count (plain text) = overdue + dueSoon
  })

  it('renders "all up to date" with no tab badge when both counts are zero', async () => {
    await renderBoth(Promise.resolve(summary(0, 0)))
    expect(screen.getByText('all up to date')).toBeTruthy()
    expect(document.querySelector('[data-slot="tab-count"]')).toBeNull()
  })

  it('falls back to the plain Training refreshers link when the count failed (promise resolved null)', async () => {
    await renderBoth(Promise.resolve(null))
    const link = screen.getByRole('link', { name: 'Training refreshers →' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/training/refreshers')
    expect(document.querySelector('[data-slot="tab-count"]')).toBeNull()
  })

  it('shows the plain link and no badge, with no placeholder, when there is no promise (no training access / Missing docs)', async () => {
    await renderBoth(null)
    expect(screen.getByRole('link', { name: 'Training refreshers →' })).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
  })
})
