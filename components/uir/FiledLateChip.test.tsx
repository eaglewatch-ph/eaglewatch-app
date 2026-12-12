import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import FiledLateChip from './FiledLateChip'

afterEach(cleanup)
const INCIDENT = '2026-11-10T02:00:00Z'

describe('FiledLateChip', () => {
  it('shows for a filing 2+ Manila days after, with the day count in the tooltip', () => {
    render(<FiledLateChip incidentAt={INCIDENT} filedAt="2026-11-13T02:00:00Z" createdAt="2026-11-13T02:00:00Z" />)
    expect(screen.getByText('Filed late').getAttribute('title')).toBe('Filed 3 days after the incident')
  })
  it('a pre-change row (no filed_at) falls back to created_at and says so', () => {
    render(<FiledLateChip incidentAt={INCIDENT} filedAt={null} createdAt="2026-11-13T02:00:00Z" />)
    expect(screen.getByText('Filed late').getAttribute('title')).toBe('Filed 3 days after the incident (time received by the server)')
  })
  it('an offline replay (filed_at on day 0, created_at on day 3) is not "Filed late" but shows "Synced late" with both gaps', () => {
    // filed_at is client-supplied, so a late receipt is never silent (a backdated claim stays visible to the SA).
    const { container } = render(<FiledLateChip incidentAt={INCIDENT} filedAt="2026-11-10T05:00:00Z" createdAt="2026-11-13T05:00:00Z" />)
    expect(container.textContent).toBe('Synced late')
    expect(container.querySelector('span')?.getAttribute('title')).toMatch(/received by the server 3 days after/)
  })
  it('same day, next day, and missing data render nothing', () => {
    const a = render(<FiledLateChip incidentAt={INCIDENT} filedAt="2026-11-11T05:00:00Z" />)
    expect(a.container.textContent).toBe('')
    const b = render(<FiledLateChip incidentAt={null} filedAt="2026-11-13T05:00:00Z" />)
    expect(b.container.textContent).toBe('')
  })
})
