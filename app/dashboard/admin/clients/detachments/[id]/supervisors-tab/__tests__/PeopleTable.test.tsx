import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }))
vi.mock('../mutations', () => ({}))
vi.mock('../load-actions', () => ({}))
vi.mock('../PromoteGuardModal', () => ({ default: () => null }))
vi.mock('../BulkPasteModal', () => ({ default: () => null }))
vi.mock('../CopyFromDetachmentMenu', () => ({ default: () => null }))

import PeopleTable from '../PeopleTable'
import ChangesList from '../ChangesList'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { SupervisorsTabData } from '../data'
import { computedRow, detail, tabData } from './people-fixtures'

afterEach(cleanup)

const mount = (data: SupervisorsTabData, canEdit = true) =>
  render(<TooltipProvider><PeopleTable detachmentId="omega" data={data} canEdit={canEdit} /></TooltipProvider>)
const table = () => within(screen.getByRole('table'))
const hasAll = (el: Element, ...tokens: string[]) => tokens.every((t) => el.className.split(/\s+/).includes(t))

describe('Supervisors list on a phone', () => {
  it('is cards below md and a table from md up, with the title and actions wrapping', () => {
    mount(tabData())
    expect(hasAll(screen.getByRole('table').parentElement!, 'hidden', 'md:block')).toBe(true)
    const cards = screen.getByTestId('supervisor-cards')
    expect(hasAll(cards, 'md:hidden')).toBe(true)
    expect(within(cards).getByText('Ana Cruz')).toBeInTheDocument()
    expect(hasAll(screen.getByRole('heading', { name: 'Supervisors' }).parentElement!.parentElement!, 'flex', 'flex-wrap')).toBe(true)
    expect(hasAll(screen.getByRole('button', { name: '+ Add supervisor' }).parentElement!, 'flex-col', 'md:flex-row')).toBe(true)
  })
})

describe('Print order', () => {
  it('is shown when the detachment has saved assignments', () => {
    mount(tabData())
    expect(screen.getByRole('link', { name: /Print order/ })).toHaveAttribute('href', expect.stringContaining('/omega/promotion-order?print=1'))
  })
  it('is hidden when no assignments are saved (the order would be an empty sheet)', () => {
    mount(tabData({ assignedSupervisors: [], rows: [] }))
    expect(screen.queryByRole('link', { name: /Print order/ })).toBeNull()
  })
})

describe('a viewer without the edit right', () => {
  // Failure caught: buttons that can only fail when pressed.
  it('gets no control that changes anything', () => {
    mount(tabData({ postedUnassigned: [{ id: 'e2', full_name: 'Dan Nilda', employee_type: 'supervisor' }] }), false)
    expect(screen.getByText('Dan Nilda is posted here but not assigned.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Edit|Assign|\+ Add supervisor|\+ Promote a guard|Supervisor since of)/ })).toBeNull()
  })
})

describe('the allowance in the row', () => {
  // Failure caught: a reliever's recorded amount reading "No data", as if nothing had been entered.
  it('a reliever with a recorded amount reads "Recorded"', () => {
    mount(tabData({}, { position: 'Supervisor Reliever', agency_subsidized: '1000', standard: 'Pro-Rated', total_actual: 1000 }))
    expect(table().getByText('Recorded')).toBeInTheDocument()
    expect(table().getByText('Agency 1,000')).toBeInTheDocument()
    expect(screen.queryByText('No data')).toBeNull()
  })

  it('a row short of its standard says by how much', () => {
    mount(tabData({}, { standard: '2000', client_subsidized: '1500', total_actual: 1500, excess_lacking: -500 }))
    expect(table().getByText('₱500 short')).toBeInTheDocument()
    expect(table().getByText('Client 1,500 · Agency none')).toBeInTheDocument()
  })

  it('counted-on-main sub row: a link to the main instead of a standard, not graded', () => {
    mount(tabData({}, { client_subsidized: '2700', pool: { kind: 'counted-on-main', mainId: 'main', mainName: 'Gamma', own_total_actual: 2700 } }))
    expect(table().getByRole('link', { name: 'Counted on Gamma' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/main?tab=supervisors')
    expect(table().queryByText(/short|over|Matches|Recorded$/)).toBeNull()
  })

  it('a pooled main says which part of the actual was recorded on its subs', () => {
    mount(tabData({}, {
      handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300,
      pool: {
        kind: 'main-pooled', subCount: 1, members: [], pooled: { ds_count: 8, ns_count: 17 },
        included: [{ detachment_id: 's36', name: '36th Site', total_actual: 2700 }], included_total: 2700, actual_client: 2700, actual_agency: null,
      },
    }))
    expect(table().getByText(/Actual \(pool\).*includes.*2,700.*recorded on 36th Site/)).toBeInTheDocument()
  })

  it('a sub supervisor not on the main keeps its own scope and carries the pool note', () => {
    mount(tabData({}, { handled: 3, pool: { kind: 'sub-own-scope', mainId: 'main', mainName: 'Gamma', reason: 'no-main-row' } }))
    expect(table().getByText(/guards are also counted in Gamma/)).toBeInTheDocument()
  })
})

describe('the Head SA chip', () => {
  const sa = (headChips: SupervisorsTabData['headChips']) => tabData({ headChips, people: { e1: detail() } }, { position: 'Security Assistant' })
  it('shows next to a head SA, greyed when the grant has no effect', () => {
    mount(sa({ e1: { clientNames: ['Planet Sports'], inactive: true } }))
    expect(table().getByText('Head SA · Planet Sports')).toHaveAttribute('title', 'Not active — no effect')
  })
  it('shows nothing for an SA who is not a head', () => {
    mount(sa({}))
    expect(screen.queryByText(/Head SA/)).toBeNull()
  })
})

describe('headcount line on a pool', () => {
  const members = [
    { id: 'omega', name: 'Omega Ortigas', ds_count: 0, ns_count: 0 },
    { id: 'a', name: '36th Site', ds_count: 1, ns_count: 3 },
    { id: 'b', name: 'Gamma', ds_count: 7, ns_count: 14 },
  ]
  it('own: its own posts', () => {
    mount(tabData())
    expect(screen.getByText(/1 person · 2 day posts \+ 1 night posts = 3 guards today/)).toBeInTheDocument()
    expect(screen.queryByText(/pooled with/i)).toBeNull()
  })
  it('main: the pooled total, how many subs, each member, and that people are judged on the pool', () => {
    mount(tabData({ headcountScope: { kind: 'pool-main', members, pooled: { ds_count: 8, ns_count: 17 } } }))
    expect(screen.getByText(/8 day posts \+ 17 night posts = 25 guards today \(pooled with 2 sub-detachments\)/)).toBeInTheDocument()
    expect(screen.getByText(/This detachment 0 DS \+ 0 NS · 36th Site 1 DS \+ 3 NS · Gamma 7 DS \+ 14 NS/)).toBeInTheDocument()
    expect(screen.getByText(/judged on the whole pool/i)).toBeInTheDocument()
  })
  it('sub: its own posts plus a link to the main', () => {
    mount(tabData({ headcountScope: { kind: 'pool-sub', mainId: 'm1', mainName: 'Gamma' } }))
    expect(screen.getByText(/2 day posts \+ 1 night posts = 3 guards today/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Gamma's pool/ })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/m1?tab=supervisors')
  })
})

describe('what the row says about the person', () => {
  // Failure caught: someone on an AWOL notice listed with no sign of which notice they are on.
  it('the status badge names the AWOL notice, in the table and on the phone card', () => {
    const base = tabData()
    mount(tabData({ assignedSupervisors: base.assignedSupervisors.map((a) => ({ ...a, status: 'awol_notice_sent', awol_notice_sequence: 2 })) }))
    expect(table().getByText('AWOL — Notice Sent (2nd)')).toBeInTheDocument()
    expect(within(screen.getByTestId('supervisor-cards')).getByText('AWOL — Notice Sent (2nd)')).toBeInTheDocument()
  })

  // Failure caught: Security Assistants and rows judged on a main counted as allowances still to record.
  it('counts recorded allowances over the rows that are graded', () => {
    const rows = [
      computedRow({ total_actual: 1000 }),
      computedRow({ employee_id: 'e2' }),
      computedRow({ employee_id: 'e3', position: 'Security Assistant' }),
      computedRow({ employee_id: 'e4', pool: { kind: 'counted-on-main', mainId: 'm', mainName: 'Gamma', own_total_actual: 100 } }),
    ]
    mount(tabData({ rows }))
    expect(screen.getByText('1 of 2 allowances recorded')).toBeInTheDocument()
  })
})

describe('What changed here', () => {
  // Failure caught: an allowance change that no longer says when in the day, by whom or what exactly was changed.
  it('an allowance change shows its date and time, who made it and each value changed', () => {
    render(<ChangesList changes={[]} audit={[{
      id: 1, changed_at: '2026-11-03T06:30:00Z', op: 'UPDATE', changed_fields: ['client_subsidized', 'count_override'],
      old_row: { client_subsidized: '1200', count_override: null }, new_row: { client_subsidized: '1500', count_override: 6 },
      actorName: 'A. Sample', employeeName: 'Ana Cruz',
    }]} />)
    expect(screen.getByRole('listitem')).toHaveTextContent(/Nov 3, 2026.*2:30.*Ana Cruz: client allowance 1200 → 1500, count override — → 6 by A\. Sample/)
  })
})
