import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import { AnomalyListPage } from '../AnomalyListPage'

const base = { title: 'Sample check', filename: 'f.csv', page: 1 }

describe('AnomalyListPage empty states', () => {
  // Catches: a rule whose query failed rendering the green "No anomalies — all clear." box.
  it('unavailable + no items shows the could-not-load text and NOT the all-clear', () => {
    render(<AnomalyListPage {...base} items={[]} unavailable />)
    expect(screen.getByText(/Couldn.t load this check\./)).toBeInTheDocument()
    expect(screen.queryByText(/all clear/i)).not.toBeInTheDocument()
  })

  it('an available check with no items still shows the all-clear', () => {
    render(<AnomalyListPage {...base} items={[]} />)
    expect(screen.getByText('No anomalies — all clear.')).toBeInTheDocument()
    expect(screen.queryByText(/Couldn.t load this check/)).not.toBeInTheDocument()
  })
})
