/** @vitest-environment jsdom */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { Quadrant } from '../Quadrant'
import type { CiStatsResult } from '@/lib/ci-stats/types'

const points: CiStatsResult['quadrant'] = [
  { id: 'p1', ref: 'CI-1', crit: 9, agency: 1, type: 'Theft', site: 'Site A', detachment_id: 'd1', risk: 'blue' },
  { id: 'p2', ref: 'CI-2', crit: 3, agency: 8, type: 'Loitering', site: 'Site B', detachment_id: 'd2', risk: 'green' },
]

describe('Quadrant', () => {
  it('carries the risk code as text in the aria-label, the dot title, the table twin and the mobile list', () => {
    render(<Quadrant points={points} showTable={false} onToggleTable={() => {}} />)

    // 1. Each dot's own aria-label enumerates its risk code (no wrapping role="img" —
    // that swallowed the Link's own name and role; see Quadrant.tsx).
    expect(screen.getByLabelText(/Code blue/).tagName).toBe('A')

    // 2. Per-dot title attribute.
    expect(screen.getByTitle(/Code blue/)).toBeTruthy()

    // 3. mobile list row (md:hidden) shows the code as text (its own text node
    // concatenated across the "crit … · agency … · Code …" interpolation).
    expect(screen.getByText(/Code blue/)).toBeTruthy()
  })

  it('table twin has a Risk column whose cell carries the code', () => {
    render(<Quadrant points={points} showTable onToggleTable={() => {}} />)
    const table = screen.getByRole('table')
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent)
    const riskCol = headers.indexOf('Risk')
    expect(riskCol).toBeGreaterThan(-1)
    const rows = within(table).getAllByRole('row').slice(1) // drop header row
    const cellsAt = rows.map((r) => within(r).getAllByRole('cell')[riskCol].textContent)
    expect(cellsAt).toContain('Code blue')
    expect(cellsAt).toContain('Code green')
  })
})
