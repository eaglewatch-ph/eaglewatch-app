import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../actions', () => ({ upsertAllowance: vi.fn() }))

import AllowanceRow from '../AllowanceRow'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'

afterEach(cleanup)

const row = (over: Partial<ComputedSupervisorRow> = {}): ComputedSupervisorRow => ({
  detachment_id: 'd1', employee_id: 'e1', position: 'Security Assistant', shift: 'DS',
  full_name: 'Manorek Reyes', guard_code: 'G1', client_subsidized: null, agency_subsidized: null,
  count_override: null, standard_override: null,
  handled: null, standard: null, total_actual: null, excess_lacking: null,
  ...over,
})

function renderRow(props: { headClientNames?: string[]; headInactive?: boolean }) {
  return render(
    <TooltipProvider>
      <table><tbody>
        <AllowanceRow row={row()} onOpenDrawer={() => {}} {...props} />
      </tbody></table>
    </TooltipProvider>,
  )
}

describe('AllowanceRow head-SA chip', () => {
  it('shows "Head SA · Planet Sports" next to the SA name', () => {
    renderRow({ headClientNames: ['Planet Sports'] })
    expect(screen.getByText('Head SA · Planet Sports')).toBeTruthy()
    expect(screen.getByText('Manorek Reyes')).toBeTruthy()
  })

  it('shows nothing for a non-head SA row', () => {
    renderRow({ headClientNames: [] })
    expect(screen.queryByText(/Head SA/)).toBeNull()
  })

  it('shows nothing when the prop is omitted', () => {
    renderRow({})
    expect(screen.queryByText(/Head SA/)).toBeNull()
  })

  it('greys an ineffective grant with the no-effect title', () => {
    renderRow({ headClientNames: ['Planet Sports'], headInactive: true })
    expect(screen.getByText('Head SA · Planet Sports').getAttribute('title')).toBe('Not active — no effect')
  })
})
