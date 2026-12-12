import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

import OtherActivitiesDashboard from '../OtherActivitiesDashboard'

// Owner decision 2026-10-07: only SAs and the admin tier may file an Other Activity,
// so the empty-state "Log a new activity" link must not be offered to anyone else
// (a supervisor who is not an SA can still VIEW the list).
afterEach(cleanup)

const base = {
  records: [],
  isElevated: true,
  isAdmin: false,
  page: 1,
  pageSize: 25,
  totalCount: 0,
  totalPages: 1,
  buildHref: () => '?',
}

describe('OtherActivitiesDashboard filing entry point', () => {
  it('offers the empty-state "Log a new activity" link to a filer', () => {
    render(<OtherActivitiesDashboard {...base} canFile />)
    expect(screen.getByRole('link', { name: /Log a new activity/ })).toBeTruthy()
  })

  it('hides it from a viewer who cannot file', () => {
    render(<OtherActivitiesDashboard {...base} canFile={false} />)
    expect(screen.queryByRole('link', { name: /Log a new activity/ })).toBeNull()
    expect(screen.getByText('No activities to show')).toBeTruthy()
  })
})
