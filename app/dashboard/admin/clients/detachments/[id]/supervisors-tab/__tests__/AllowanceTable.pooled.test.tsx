import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
vi.mock('../AllowanceMathDrawer', () => ({ default: () => null }))
vi.mock('../AllowanceFormulaModal', () => ({ default: () => null }))
vi.mock('../BulkPasteModal', () => ({ default: () => null }))
vi.mock('../CopyFromDetachmentMenu', () => ({ default: () => null }))
vi.mock('../RecomputeBanner', () => ({ default: () => null }))
vi.mock('../AllowanceRow', () => ({ default: () => null }))

import AllowanceTable from '../AllowanceTable'
import type { HeadcountScope } from '@/lib/allowance/pool-scope'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'

afterEach(cleanup)
const mount = (scope: HeadcountScope, own = { ds_count: 0, ns_count: 0 }, rows: ComputedSupervisorRow[] = []) =>
  render(<AllowanceTable rows={rows} headcount={own} tiers={[]} detachmentId="omega" headcountScope={scope} />)
const members = [
  { id: 'omega', name: 'Omega Ortigas', ds_count: 0, ns_count: 0 },
  { id: 'a', name: '36th Site', ds_count: 1, ns_count: 3 },
  { id: 'b', name: 'Gamma', ds_count: 7, ns_count: 14 },
]
const row = (over: Partial<ComputedSupervisorRow>): ComputedSupervisorRow => ({
  detachment_id: 'omega', employee_id: 'dc', position: 'Detachment Commander', shift: null, full_name: 'Dee Cee', guard_code: null,
  client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
  handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300, ...over,
})

describe('AllowanceTable — Live IDOF headcount on a pool (R8)', () => {
  it('own: unchanged line', () => {
    mount({ kind: 'own' }, { ds_count: 2, ns_count: 1 })
    expect(screen.getByText('2 DS + 1 NS = 3 guards')).toBeInTheDocument()
    expect(screen.queryByText(/pooled with/i)).toBeNull()
  })
  it('main: "pooled with 2 sub-detachments", the pooled total, a per-member breakdown, and the judged-on-the-pool sentence', () => {
    mount({ kind: 'pool-main', members, pooled: { ds_count: 8, ns_count: 17 } })
    expect(screen.getByText(/pooled with 2 sub-detachments/i)).toBeInTheDocument()
    expect(screen.getByText('8 DS + 17 NS = 25 guards')).toBeInTheDocument()
    expect(screen.getByText(/This detachment 0 DS \+ 0 NS · 36th Site 1 DS \+ 3 NS · Gamma 7 DS \+ 14 NS/)).toBeInTheDocument()
    expect(screen.getByText(/judged on the whole pool/i)).toBeInTheDocument()
  })
  it('one sub reads "1 sub-detachment"', () => {
    mount({ kind: 'pool-main', members: members.slice(0, 2), pooled: { ds_count: 1, ns_count: 3 } })
    expect(screen.getByText(/pooled with 1 sub-detachment\b/i)).toBeInTheDocument()
  })
  it('sub: its own figure plus a link to the main, no pool total', () => {
    mount({ kind: 'pool-sub', mainId: 'm1', mainName: 'Omega Ortigas' }, { ds_count: 2, ns_count: 1 })
    expect(screen.getByText('2 DS + 1 NS = 3 guards')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Omega Ortigas/ })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/m1?tab=supervisors')
    expect(screen.queryByText(/pooled with \d/i)).toBeNull()
  })
  it('the "allowances recorded" chip ignores counted-on-main rows (they never carry their own actual)', () => {
    const counted = row({ detachment_id: 's', employee_id: 'dc2', handled: null, standard: null, total_actual: null, excess_lacking: null,
      pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: null } })
    mount({ kind: 'pool-main', members, pooled: { ds_count: 8, ns_count: 17 } }, undefined, [row({}), counted])
    expect(screen.getByText('1 of 1 allowances recorded')).toBeInTheDocument()
  })
})
