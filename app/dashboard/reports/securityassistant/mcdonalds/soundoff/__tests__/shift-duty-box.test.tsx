import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { ComponentProps } from 'react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/soundoff',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/store-groups/actions', () => ({ moveStoreGroupBranch: vi.fn(), setStoreGroupName: vi.fn() }))
type Target = { startSoundoff: { id: string } | null; endSoundoff: { id: string } | null }
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({
  default: ({ target }: { target: Target }) => <p data-testid="card">{`${target.startSoundoff?.id} ${target.endSoundoff?.id}`}</p>,
}))

import DutyMonitorClient from '../DutyMonitorClient'
type Props = ComponentProps<typeof DutyMonitorClient>
type Det = Props['saSections'][number]['groups'][number]['detachments'][number]

const snap = (id: string, type: 'start' | 'end', time: string): Det['dsStartList'][number] => ({
  id, type, time, guardName: 'Guard A', guardId: 'g1', shift: 'DS', hoursRendered: null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, updatedAt: null, submittedById: 'u1', submittedByName: null, lastEditedById: null,
  lastEditedByName: null, editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
})
const duty = (startId: string, endId: string) => ({
  guardId: 'g1', guardName: 'Guard A', workDate: '2026-10-06', startId, endId, unmatchedStaffEndId: null, start: null, end: null, endedElsewhere: false,
})
const view: Det['dsShift'] = {
  status: 'completed', required: 1, have: 0, reported: 1, atEnd: 1, coveredByDay: 0, over: true, running: false, needsAction: false, at: null,
  findings: [], duties: [duty('s1', 'e1'), duty('s2', 'e2')], dayOffNames: [], dayOffIds: [],
}
const required = { total: 1, base: 1, temp: 0, actual: 1, staticCount: 0, drift: false, sourceLines: [] }
const det: Det = {
  id: 'd1', name: 'Store 1',
  dsCount: 1, nsCount: 0, dsHrsLabel: '', nsHrsLabel: '', dsTimeRange: '7AM-7PM', nsTimeRange: '—',
  dsStart: null, dsEnd: null, nsStart: null, nsEnd: null, dsHoursPerDay: 12, nsHoursPerDay: 12, dsDriftTip: null, nsDriftTip: null,
  onDutyGuards: [], dayOffGuards: [],
  dsStartList: [snap('s1', 'start', '2026-10-06T07:00:00+08:00'), snap('s2', 'start', '2026-10-06T14:00:00+08:00')],
  dsEndList: [snap('e1', 'end', '2026-10-06T12:00:30+08:00'), snap('e2', 'end', '2026-10-06T19:00:00+08:00')],
  nsStartList: [], nsEndList: [], dsStatus: 'completed', nsStatus: 'na',
  dsShift: view, nsShift: { ...view, status: 'na', required: 0, duties: [] }, lastNight: null,
  dsUirCount: 0, nsUirCount: 0, dsRequired: required, nsRequired: { ...required, total: 0, base: 0, actual: 0 },
}

describe('DutyMonitorClient last night', () => {
  it('a finished last night still shows this morning\'s End on today\'s page', () => {
    const filing = (at: string) => ({ at, about: false, byStaff: false, filedLate: false, claimedHours: null })
    const lastNight: Det['dsShift'] = {
      ...view,
      duties: [{ ...duty('n1', 'n2'), start: filing('2026-10-05T18:45:00+08:00'), end: filing('2026-10-06T06:05:00+08:00') }],
    }
    render(<DutyMonitorClient
      saSections={[{ saKey: 'k', saName: 'Sa One', targets: [], groups: [{ group: null, detachments: [{ ...det, lastNight }] }] }]}
      saGroups={[]} dayOffTotal={0} today="Tuesday" dateValue="2026-10-06" isAdmin userIsAdminTier canEditMasterLists userId="u1"
      canEditGroups={false} viewing="today" nowMs={0} nextChangeAt={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    expect(screen.getAllByText('Last night: Completed, Guard A, 6:45 PM to 6:05 AM').length).toBeGreaterThan(0)
  })

  it('says a day guard covered the other post, before a filing at another store', () => {
    const lastNight: Det['dsShift'] = {
      ...view, duties: [], findings: [{ kind: 'closes_other_store', guard: 'Guard B' }, { kind: 'day_guard_posts', posts: 1 }],
    }
    render(<DutyMonitorClient
      saSections={[{ saKey: 'k', saName: 'Sa One', targets: [], groups: [{ group: null, detachments: [{ ...det, lastNight }] }] }]}
      saGroups={[]} dayOffTotal={0} today="Tuesday" dateValue="2026-10-06" isAdmin userIsAdminTier canEditMasterLists userId="u1"
      canEditGroups={false} viewing="today" nowMs={0} nextChangeAt={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    expect(screen.getAllByText("Last night: Completed. 1 post covered by the day guard. Guard B's End here closes a Start at another store.").length)
      .toBeGreaterThan(0)
  })
})

describe('DutyMonitorClient review card', () => {
  it('opens the clicked duty, not the same guard\'s first one', () => {
    render(<DutyMonitorClient
      saSections={[{ saKey: 'k', saName: 'Sa One', targets: [], groups: [{ group: null, detachments: [det] }] }]}
      saGroups={[]} dayOffTotal={0} today="Tuesday" dateValue="2026-10-06" isAdmin userIsAdminTier canEditMasterLists userId="u1"
      canEditGroups={false} viewing="past" nowMs={0} nextChangeAt={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    fireEvent.click(screen.getByRole('button', { name: /7:00 PM/ }))
    expect(screen.getByTestId('card').textContent).toBe('s2 e2')
  })
})
