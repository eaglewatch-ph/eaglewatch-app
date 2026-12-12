import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import GuardHomeBottomBar from '../GuardHomeBottomBar'

afterEach(() => cleanup())

describe('GuardHomeBottomBar', () => {
  it('has the two filing slots and no Guard Guide slot by default', () => {
    render(<GuardHomeBottomBar />)
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      '/dashboard/reports/guard/soundoff/new',
      '/dashboard/reports/guard/uir/new',
    ])
    expect(screen.queryByRole('link', { name: /Guard Guide/ })).toBeNull()
  })

  it('shows the Guard Guide slot as a third link only with the prop', () => {
    render(<GuardHomeBottomBar showGuide />)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(3)
    expect(screen.getByRole('link', { name: /Guard Guide/ }).getAttribute('href')).toBe('/dashboard/reports/guard/guide')
  })
})
