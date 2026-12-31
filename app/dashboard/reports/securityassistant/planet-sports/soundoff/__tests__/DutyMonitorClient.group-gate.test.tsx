import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react'
import type { ComponentProps } from 'react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/planet-sports/soundoff',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))
vi.mock('@/lib/store-groups/actions', () => ({ moveStoreGroupBranch: vi.fn(), setStoreGroupName: vi.fn() }))

import DutyMonitorClient from '../DutyMonitorClient'
type Props = ComponentProps<typeof DutyMonitorClient>

const group = { storeGroup: 1, name: 'Iloilo', anchorId: 'd1', memberIds: ['d1'], members: [{ id: 'd1', name: 'PS Alpha' }], relieverId: null }
type Det = Props['saSections'][number]['groups'][number]['detachments'][number]
// A neutral, fully-shaped row (no sound-offs, nothing on duty, no IDOF drift).
const requiredZero = { total: 0, base: 0, temp: 0, actual: 0, staticCount: 0, drift: false, sourceLines: [] }
const emptyShift: Det['dsShift'] = {
  status: 'na', required: 0, have: 0, reported: 0, atEnd: 0, coveredByDay: 0, over: false, running: false, needsAction: false, at: null,
  findings: [], duties: [], dayOffNames: [], dayOffIds: [],
}
const det: Det = {
  id: 'd1', name: 'PS Alpha',
  dsCount: 0, nsCount: 0, dsHrsLabel: '', nsHrsLabel: '',
  dsTimeRange: '7AM-7PM', nsTimeRange: '7PM-7AM',
  dsStart: null, dsEnd: null, nsStart: null, nsEnd: null,
  dsHoursPerDay: 12, nsHoursPerDay: 12, dsDriftTip: null, nsDriftTip: null,
  onDutyGuards: [], dayOffGuards: [],
  dsStartList: [], dsEndList: [], nsStartList: [], nsEndList: [],
  dsShift: emptyShift, nsShift: emptyShift, lastNight: null,
  dsStatus: 'na', nsStatus: 'na', dsUirCount: 0, nsUirCount: 0,
  dsRequired: requiredZero, nsRequired: requiredZero,
}

function props(canEditGroups: boolean): Props {
  return {
    saSections: [{ saKey: 'e1', saName: 'Ana Reyes', targets: [group], groups: [{ group, detachments: [det] }] }],
    saGroups: [], dayOffTotal: 0, today: '2026-10-02', dateValue: '2026-10-02', viewing: 'past', nowMs: 0, nextChangeAt: null,
    isAdmin: true, userIsAdminTier: false, canEditMasterLists: true,
    userId: 'u1', saDetachmentIds: ['d1'], unmatchedSoundoffs: [], hiddenActiveNoIdof: [],
    canEditGroups,
  } as unknown as Props
}

function expandMobileSections(container: HTMLElement) {
  // Mobile SA sections render groups only when open. Open ONLY the mobile toggle: scope the
  // query to the mobile wrapper (the md:hidden block) so a desktop SA header that is also a
  // toggle is never clicked (that would collapse the desktop rows this test counts).
  const mobile = container.querySelector('.md\\:hidden') as HTMLElement | null
  if (!mobile) throw new Error('mobile wrapper not found — adjust the selector to the real md:hidden container')
  for (const b of within(mobile).queryAllByRole('button', { name: /Ana Reyes/ })) fireEvent.click(b)
}

describe('Sound-off group edit controls', () => {
  it('a supervisor (canEditGroups=false) sees no Assign and no rename, desktop or mobile', () => {
    const { container } = render(<DutyMonitorClient {...props(false)} />)
    expandMobileSections(container)
    expect(screen.queryAllByRole('button', { name: 'Assign' })).toHaveLength(0)
    expect(screen.queryAllByRole('button', { name: 'Rename Group 1' })).toHaveLength(0)
    expect(screen.getAllByText(/Iloilo/).length).toBeGreaterThan(0)   // the label still shows
  })
  it('an SA of the client (canEditGroups=true) gets both controls on desktop AND mobile', () => {
    const { container } = render(<DutyMonitorClient {...props(true)} />)
    expandMobileSections(container)
    expect(screen.getAllByRole('button', { name: 'Assign' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Rename Group 1' })).toHaveLength(2)
  })
})

describe('Sound-off SA identity is the snapshot saKey, not the employee id', () => {
  // 'unassigned' and every `raw:<name>` SA share no employee id, so only saKey tells them apart.
  const groupA = { ...group, storeGroup: 1, name: 'Iloilo', anchorId: 'd1', memberIds: ['d1'] }
  const groupB = { storeGroup: 2, name: 'Cebu', anchorId: 'd2', memberIds: ['d2'], members: [{ id: 'd2', name: 'Beta' }], relieverId: null }
  const detA: Det = { ...det, id: 'd1', name: 'Alpha' }
  const detB: Det = { ...det, id: 'd2', name: 'Beta' }
  const twoNullSaProps = (): Props => ({
    ...props(true),
    saSections: [
      { saKey: 'raw:Dee Lim', saName: 'Dee Lim', targets: [groupA], groups: [{ group: groupA, detachments: [detA] }] },
      { saKey: 'unassigned', saName: 'No SA Assigned', targets: [groupB], groups: [{ group: groupB, detachments: [detB] }] },
    ],
  })
  const mobileOf = (container: HTMLElement) => container.querySelector('.md\\:hidden') as HTMLElement

  it('expanding one raw-keyed SA does not expand the other, and React sees no duplicate keys', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container } = render(<DutyMonitorClient {...twoNullSaProps()} />)
    const mobile = mobileOf(container)
    fireEvent.click(within(mobile).getByRole('button', { name: /Dee Lim/ }))
    expect(within(mobile).queryAllByText(/Iloilo/).length).toBeGreaterThan(0)
    expect(within(mobile).queryAllByText(/Cebu/)).toHaveLength(0)
    const dupKey = errSpy.mock.calls.filter((c) => /same key|unique "key"/i.test(String(c[0])))
    expect(dupKey).toHaveLength(0)
    errSpy.mockRestore()
  })

  it('filtering to one raw-keyed SA hides the other', () => {
    const { container } = render(<DutyMonitorClient {...twoNullSaProps()} />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'raw:Dee Lim' } })
    expect(screen.queryAllByText('No SA Assigned').filter((el) => el.tagName !== 'OPTION')).toHaveLength(0)   // the <option> stays in the list
    expect(within(mobileOf(container)).getAllByText('Dee Lim').length).toBeGreaterThan(0)
  })
})

describe('Sound-off card on the viewer\'s own record (#66)', () => {
  const OWN = 'abcdef01-0000-4000-8000-00000000000a'
  const OTHER = 'abcdef01-0000-4000-8000-00000000000b'
  // A Start with no End yet: the End tab is where an SA gets "Create End of Duty".
  const startSnap = (guardId: string, name: string) => ({
    time: '2026-10-02T00:00:00Z', guardName: name, guardId, id: `s-${guardId}`, type: 'start', shift: 'DS', hoursRendered: null,
    photoUrl: null, photoSource: null, photoReused: false, latitude: null, longitude: null, updatedAt: null,
    submittedById: 'u9', submittedByName: name, lastEditedById: null, lastEditedByName: null,
    editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
  })
  const openEndTab = (guardId: string, name: string, ownEmployeeIds: string[]) => {
    const p = props(true)
    const row = { ...det, dsStartList: [startSnap(guardId, name)] } as unknown as Det
    p.saSections[0].groups[0].detachments = [row]
    const { container } = render(<DutyMonitorClient {...p} ownEmployeeIds={ownEmployeeIds} />)
    expandMobileSections(container)   // the SA open-state is shared, so this opens the desktop grid too
    fireEvent.click(screen.getAllByTitle('Click to review sound-off')[0])
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
  }

  // FAILS IF the page's own employee ids stop reaching the card: an SA gets "Create End of Duty" on their own row and the server refuses it (createGuardSoundoffAsSA).
  it('offers no Create End of Duty on the SA\'s own row, but still does on a colleague\'s', () => {
    openEndTab(OWN, 'Own Guard', [OWN])
    expect(screen.getByText(/End of Duty not yet submitted/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create End of Duty/ })).toBeNull()
    // FAILS IF the button is hidden with no reason (the DTR footer notice does not render on this page).
    expect(screen.getByText(/can't backfill your own sound-off/)).toBeInTheDocument()
    cleanup()
    openEndTab(OTHER, 'Colleague Guard', [OWN])
    expect(screen.getByRole('button', { name: /Create End of Duty/ })).toBeInTheDocument()
    expect(screen.queryByText(/can't backfill your own sound-off/)).toBeNull()
  })
})
