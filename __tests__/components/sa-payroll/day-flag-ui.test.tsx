// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import DayFlagDot from '@/components/sa-payroll/DayFlagDot'
import DayFlagNotes from '@/components/sa-payroll/DayFlagNotes'

afterEach(cleanup)

describe('DayFlagDot', () => {
  it('withNote={false} uses the short label (the note is listed above the SA grid)', () => {
    render(<DayFlagDot note="check the End" withNote={false} />)
    const dot = screen.getByRole('img', { name: 'Flagged by an admin' })
    expect(dot.getAttribute('title')).toBe('Flagged by an admin')
    expect(dot.getAttribute('aria-label')).not.toContain('check the End')
  })
  it('is an image with the note in its accessible name and title', () => {
    render(<DayFlagDot note="check the End" />)
    const dot = screen.getByRole('img', { name: 'Flagged by an admin: check the End' })
    expect(dot.getAttribute('title')).toBe('Flagged by an admin: check the End')
  })
})
describe('DayFlagNotes', () => {
  it('lists each flagged day with its note', () => {
    render(<DayFlagNotes known flags={[{ workDate: '2026-11-03', note: 'check the End' }, { workDate: '2026-11-05', note: 'second' }]} />)
    expect(screen.getByRole('heading', { name: /An admin flagged 2 days on this payroll/ })).toBeTruthy()
    expect(screen.getByText('check the End')).toBeTruthy()
    expect(screen.getByText('Nov 3:')).toBeTruthy()
    expect(screen.getByText('Nov 5:')).toBeTruthy()
  })
  it('renders nothing when there are no flags', () => {
    const { container } = render(<DayFlagNotes known flags={[]} />)
    expect(container.innerHTML).toBe('')
  })
  it('an unreadable flag list says so instead of looking clean', () => {
    render(<DayFlagNotes known={false} flags={[]} />)
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t check for admin day flags/)
  })
  it('uses the singular heading for one day', () => {
    render(<DayFlagNotes known flags={[{ workDate: '2026-11-03', note: 'x' }]} />)
    expect(screen.getByRole('heading', { name: /An admin flagged a day on this payroll/ })).toBeTruthy()
  })
})
