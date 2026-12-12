// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import DayProgressCell from '@/app/dashboard/reports/admin/sa-payroll/DayProgressCell'

describe('DayProgressCell', () => {
  it('shows mine/total with a title', () => {
    render(<DayProgressCell progress={{ mine: 12, total: 16 }} />)
    const el = screen.getByText('12/16')
    expect(el.getAttribute('title')).toBe('Reviewed by you: 12 of 16 days')
    expect(el.getAttribute('data-complete')).toBe('false')
  })
  it('marks a complete count', () => {
    render(<DayProgressCell progress={{ mine: 16, total: 16 }} />)
    const el = screen.getByText('16/16')
    expect(el.getAttribute('data-complete')).toBe('true')
    expect(el.className).toContain('green')
  })
  it('null is unavailable, never 0/16', () => {
    render(<DayProgressCell progress={null} />)
    const el = screen.getByText('—')
    expect(el.getAttribute('title')).toBe('Review progress unavailable')
    expect(screen.queryByText(/\/16/)).toBeNull()
  })
  it('undefined (non-pending) is a bare dash without the unavailable title', () => {
    render(<DayProgressCell progress={undefined} />)
    expect(screen.getByText('—').getAttribute('title')).toBeNull()
  })
})
