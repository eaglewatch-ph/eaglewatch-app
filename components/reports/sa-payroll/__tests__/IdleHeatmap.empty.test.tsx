import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { IdleHeatmap } from '@/components/reports/sa-payroll/IdleHeatmap'

const zeroRow = { saId: 's1', name: 'Ana', bins: new Array(24).fill(0) }

describe('IdleHeatmap empty state', () => {
  it('defaults to "No idle time recorded this period."', () => {
    render(<IdleHeatmap rows={[zeroRow]} />)
    expect(screen.getByText('No idle time recorded this period.')).toBeTruthy()
  })
  it('shows the caller-supplied text when some SAs were left out', () => {
    render(<IdleHeatmap rows={[zeroRow]} emptyText="No idle time among the SAs whose hours loaded." />)
    expect(screen.getByText('No idle time among the SAs whose hours loaded.')).toBeTruthy()
    expect(screen.queryByText('No idle time recorded this period.')).toBeNull()
  })
})
