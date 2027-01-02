import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

let params = ''
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/soundoff',
  useSearchParams: () => new URLSearchParams(params),
}))
vi.mock('@/lib/store-groups/actions', () => ({ moveStoreGroupBranch: vi.fn(), setStoreGroupName: vi.fn(), setStoreGroupReliever: vi.fn() }))
vi.mock('@/components/reports/dmc/DmcNewSoundoffsBanner', () => ({ DmcNewSoundoffsBanner: () => null }))
vi.mock('@/components/reports/EditShiftTimesModal', () => ({ default: () => null }))
vi.mock('../FileForGuardDialog', () => ({ FileForGuardDialog: ({ assigned, onPick }: { assigned: { name: string }[]; onPick: (g: { id: string; name: string }) => void }) => <>
  <button type="button" onClick={() => onPick({ id: 'g9', name: 'Guard Picked' })}>pick guard</button>
  <ol aria-label="assigned guards">{assigned.map((g, i) => <li key={i}>{g.name}</li>)}</ol>
</> }))
type Box = { target: { startSoundoff: { id: string } | null; endSoundoff: { id: string } | null }; closesStartId?: string; initialTab?: string; formShift?: string; uirShort?: boolean; viewer?: { ownEmployeeIds?: string[] }; canFile?: boolean }
const boxes: Box[] = []
vi.mock('@/components/reports/dmc/GuardBox', () => ({ default: (props: Box) => { boxes.push(props); return null } }))

import SoundoffBoard, { type SoundoffBoardProps } from '../SoundoffBoard'
import { duty, extras, filing, mark, sections, shift, store } from './fixtures'

const props = (over: Partial<SoundoffBoardProps> = {}): SoundoffBoardProps => ({
  client: 'mcdonalds', saSections: sections(store('a')), saGroups: [], dayOffTotal: 0, today: 'Wednesday, December 30, 2026',
  dateValue: '2026-12-30', viewing: 'today', nowMs: 0, nextChangeAt: null, extras: extras(), initialLayout: 'laptop',
  isAdmin: false, userIsAdminTier: false, isSA: true, canEditMasterLists: true, userId: 'u1', saDetachmentIds: ['a'],
  ownEmployeeIds: [], canEditGuardReports: true, hoursEditableIds: ['a'], canEditGroups: false, unmatchedSoundoffs: [], hiddenActiveNoIdof: [],
  ...over,
})
const snap = (id: string, type: 'start' | 'end', time: string) => ({
  id, type, time, guardName: 'Guard Alpha', guardId: 'g1', shift: 'DS' as const, hoursRendered: null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, updatedAt: null, submittedById: 'u9', submittedByName: null, lastEditedById: null,
  lastEditedByName: null, editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
})
const open = (startId: string, at: string) => duty({ startId, start: filing(at) })
const noEnd = () => store('a', {
  dsShift: shift('no_end', { over: true, needsAction: true, reported: 1, duties: [open('s1', '2026-12-30T07:00:00+08:00'), open('s2', '2026-12-30T14:00:00+08:00')] }),
  dsStartList: [snap('s1', 'start', '2026-12-30T07:00:00+08:00'), snap('s2', 'start', '2026-12-30T14:00:00+08:00')],
})

beforeEach(() => { params = ''; boxes.length = 0 })

describe('File End', () => {
  // FAILS IF the second of one guard's two open duties files its End against the first Start.
  it.each(['laptop', 'phone'] as const)('%s: sends the clicked duty\'s Start id', (initialLayout) => {
    render(<SoundoffBoard {...props({ initialLayout, saSections: sections(noEnd()) })} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'File End' })[1])
    expect(boxes.at(-1)).toMatchObject({ closesStartId: 's2', target: { startSoundoff: { id: 's2' }, endSoundoff: null } })
  })

  // FAILS IF an End created from a guard's line is stamped from the date, so it can close the guard's other (later) Start.
  it('a guard line opened on an open duty names its Start too', () => {
    render(<SoundoffBoard {...props({ saSections: sections(noEnd()) })} />)
    fireEvent.click(screen.getAllByTitle('Click to review sound-off')[1])
    expect(boxes.at(-1)).toMatchObject({ closesStartId: 's1', target: { startSoundoff: { id: 's1' }, endSoundoff: null } })
  })

  // FAILS IF "File for a guard" on a night cell opens a day-shift form, so a night duty is filed as a day one.
  it.each([
    ['the night cell', 'nsShift', 'NS'],
    ['the last night cell', 'lastNight', 'NS'],
    ['the day cell', 'dsShift', 'DS'],
  ] as const)('File for a guard from %s: the form starts on its shift', (_case, key, expected) => {
    render(<SoundoffBoard {...props({ saSections: sections(store('a', { [key]: shift('no_start', { needsAction: true }) })) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'File for a guard' }))
    fireEvent.click(screen.getByRole('button', { name: 'pick guard' }))
    expect(boxes.at(-1)).toMatchObject({ formShift: expected, target: { guardId: 'g9' } })
  })

  // FAILS IF the board offers what the server refuses: filing on the viewer's own record.
  it('is not offered on the viewer\'s own duty, and the card is told who is looking', () => {
    render(<SoundoffBoard {...props({ saSections: sections(noEnd()), ownEmployeeIds: ['g1'] })} />)
    expect(screen.queryByRole('button', { name: 'File End' })).toBeNull()
    fireEvent.click(screen.getAllByTitle('Click to review sound-off')[2])
    expect(boxes.at(-1)).toMatchObject({ target: { startSoundoff: { id: 's2' } }, viewer: { ownEmployeeIds: ['g1'] } })
  })
})

describe('who sees what', () => {
  const data = { saSections: sections(noEnd()), extras: extras({ uirMarks: { s1: mark() } }) }

  // FAILS IF the "No UIR" chip opens a tab that does not know the board already calls the day short, or a duty still running is called short.
  it('hands the box the verdict its chip shows', () => {
    const view = render(<SoundoffBoard {...props(data)} />)
    fireEvent.click(screen.getByRole('button', { name: 'No UIR, Guard Alpha: open incident report history' }))
    expect(boxes.at(-1)).toMatchObject({ uirShort: true })
    view.unmount()
    const running = store('a', { dsShift: shift('on_duty', { running: true, duties: [duty()] }), dsStartList: [snap('s1', 'start', '2026-12-30T06:45:00+08:00')] })
    render(<SoundoffBoard {...props({ saSections: sections(running), extras: data.extras })} />)
    fireEvent.click(screen.getByRole('button', { name: /open incident report history/ }))
    expect(boxes.at(-1)).toMatchObject({ uirShort: false })
  })

  it('an SA edits the hours and opens the report history from the mark', () => {
    render(<SoundoffBoard {...props(data)} />)
    expect(screen.getByRole('button', { name: 'Edit day shift hours, Store a' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /No UIR, Guard Alpha/ }))
    expect(boxes.at(-1)).toMatchObject({ initialTab: 'uir' })
  })

  // FAILS IF a supervisor gets a button the save action or the report page refuses.
  it('a supervisor gets no hours button and a mark that does not open', () => {
    render(<SoundoffBoard {...props({ ...data, isSA: false, isAdmin: true, hoursEditableIds: [] })} />)
    expect(screen.queryByRole('button', { name: /Edit day shift hours/ })).toBeNull()
    expect(screen.getByText('No UIR')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /No UIR/ })).toBeNull()
  })

  // FAILS IF a supervisor gets the group controls, or the Planet Sports button loses its own word.
  it('shows the group button only when groups may be edited', () => {
    const { rerender } = render(<SoundoffBoard {...props({ client: 'planet-sports' })} />)
    expect(screen.queryByRole('button', { name: 'Assign' })).toBeNull()
    rerender(<SoundoffBoard {...props({ client: 'planet-sports', canEditGroups: true })} />)
    expect(screen.getByRole('button', { name: 'Assign' })).toBeInTheDocument()
  })
})

describe('last night', () => {
  // FAILS IF this morning's End of last night's duty is shown nowhere on today's page.
  it('keeps a finished last night\'s End on the page', () => {
    const lastNight = shift('completed', { over: true, reported: 1, duties: [duty({
      startId: 'n1', endId: 'n2', workDate: '2026-12-29', start: filing('2026-12-29T18:45:00+08:00'), end: filing('2026-12-30T06:05:00+08:00'),
    })], findings: [{ kind: 'day_guard_posts', posts: 1 }] })
    render(<SoundoffBoard {...props({ saSections: sections(store('a', { lastNight })) })} />)
    expect(screen.getByRole('columnheader', { name: /Last night/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /End 6:05 AM/ })).toBeInTheDocument()
    // ... and why a two-post night with one guard's duty is not short.
    expect(screen.getByText('1 post covered by the day guard')).toBeInTheDocument()
  })
})

describe('search and filter together', () => {
  const late = (id: string, name: string) => store(id, { dsShift: shift('no_start', { running: true, needsAction: true }), name })
  const many = sections(late('a', 'Alpha Plaza'), late('b', 'Bravo Plaza'), store('c', { name: 'Charlie Corner' }))

  // FAILS IF the tile counts stores the search has removed, or the list ignores one of the two.
  it('counts and lists only what both allow', () => {
    params = 'show=needs'
    render(<SoundoffBoard {...props({ saSections: many })} />)
    expect(screen.getByRole('button', { name: /^2\s*Needs action$/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'bravo' } })
    expect(screen.getByRole('button', { name: /^1\s*Needs action$/ })).toBeInTheDocument()
    expect(screen.getByText('Bravo Plaza')).toBeInTheDocument()
    expect(screen.queryByText('Alpha Plaza')).toBeNull()
  })
})

describe('several SAs', () => {
  // FAILS IF two SAs with no employee id share their open state (they are told apart by saKey only).
  it('opens one SA without opening the other', () => {
    const two = [...sections(store('a', { name: 'Alpha Plaza' })), { ...sections(store('b', { name: 'Bravo Plaza' }))[0], saKey: 'raw:Dee', saName: 'Dee Lim' }]
    render(<SoundoffBoard {...props({ saSections: two })} />)
    expect(screen.queryByText('Alpha Plaza')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Dee Lim/ }))
    expect(screen.getByText('Bravo Plaza')).toBeInTheDocument()
    expect(screen.queryByText('Alpha Plaza')).toBeNull()
  })
})

describe('incident reports filed at the store', () => {
  const night = () => shift('completed', { over: true, reported: 1, duties: [duty({
    startId: 'n1', endId: 'n2', workDate: '2026-12-29', start: filing('2026-12-29T18:45:00+08:00'), end: filing('2026-12-30T06:05:00+08:00'),
  })] })
  const det = store('a', {
    dsShift: shift('on_duty', { running: true, have: 1, duties: [duty()] }), nsShift: shift('due'), lastNight: night(),
    uirBy: { DS: ['g1', 'g1', 'g9'], NS: [], LAST: ['g1'] },
  })
  const data = { saSections: sections(det), extras: extras({ otherReports: { a: { DS: 1, NS: 0 } } }) }
  const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href')

  // FAILS IF a shift loses its count of the store's reports once the reporter is on a duty line, or the link opens another store or night.
  it('counts every report of the shift, says how many are by guards not listed, and links to them', () => {
    render(<SoundoffBoard {...props(data)} />)
    expect(href('3 incident reports here, 1 by a guard not listed')).toBe('/dashboard/reports/securityassistant/uir?store=a&from=2026-12-30')
    expect(href('1 incident report here')).toBe('/dashboard/reports/securityassistant/uir?store=a&from=2026-12-29')
    // Tonight has none: a dash, as the old column had.
    expect(screen.getByText('Incident reports here: —')).toBeInTheDocument()
  })
})

describe('filing for a guard', () => {
  // FAILS IF the box drops the store's guards who are not on the call list, puts them above it, or lists a guard twice.
  it('lists the call-list guard first, then the other assigned guards, nobody twice', () => {
    const short = store('a', { dsShift: shift('no_start', { needsAction: true }) })
    render(<SoundoffBoard {...props({ saSections: sections(short), extras: extras({
      callGuards: { 'a:DS': [{ guardId: 'g2', name: 'Guard Bravo', phone: 'phone-2', lastWorkedThisShift: true }] },
      assignedGuards: { a: [{ guardId: 'g1', name: 'Guard Alpha' }, { guardId: 'g2', name: 'Guard Bravo' }] },
    }) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'File for a guard' }))
    const listed = within(screen.getByRole('list', { name: 'assigned guards' })).getAllByRole('listitem')
    expect(listed.map((li) => li.textContent)).toEqual(['Guard Bravo', 'Guard Alpha'])
  })

  // FAILS IF File End is offered where the create action refuses: a closed period, or an admin without the guard-report edit.
  it.each([
    ['a closed period', { extras: extras({ openToFile: { day: [], lastNight: ['a'] } }) }],
    ['an admin without the edit right', { userIsAdminTier: true, canEditGuardReports: false }],
  ])('offers no File End in %s', (_case, over) => {
    render(<SoundoffBoard {...props({ saSections: sections(noEnd()), ...over })} />)
    expect(screen.queryByRole('button', { name: 'File End' })).toBeNull()
    // Nor from the guard's name: the box is told, so its card offers no Create.
    fireEvent.click(screen.getAllByTitle('Click to review sound-off')[0])
    expect(boxes.at(-1)).toMatchObject({ canFile: false })
  })

  // FAILS IF picking a guard who already has a Start opens a blank "not yet submitted" box, which invites a second Start.
  it.each([
    ['the open one of two', [duty({ guardId: 'g9', startId: 's3', endId: 'e3' }), duty({ guardId: 'g9', startId: 's4' })], { startSoundoff: { id: 's4' }, endSoundoff: null }],
    ['an ended one when that is all', [duty({ guardId: 'g9', startId: 's3', endId: 'e3' })], { startSoundoff: { id: 's3' }, endSoundoff: { id: 'e3' } }],
  ])('opens the picked guard on %s', (_case, own, target) => {
    const short = store('a', {
      dsShift: shift('no_start', { needsAction: true, duties: [duty(), ...own] }),
      dsStartList: ['s1', 's3', 's4'].map((id) => snap(id, 'start', '2026-12-30T06:45:00+08:00')),
      dsEndList: [snap('e3', 'end', '2026-12-30T11:00:00+08:00')],
    })
    render(<SoundoffBoard {...props({ saSections: sections(short) })} />)
    fireEvent.click(screen.getByRole('button', { name: 'File for a guard' }))
    fireEvent.click(screen.getByRole('button', { name: 'pick guard' }))
    expect(boxes.at(-1)).toMatchObject({ target: { guardId: 'g9', ...target } })
  })
})

describe('the group bar and the day-off list', () => {
  // FAILS IF a vacant reliever post reads like a filled one, or an unread one reads "vacant".
  it('names the reliever, says vacant, and says nothing when not read', () => {
    const { rerender } = render(<SoundoffBoard {...props({ extras: extras({ relievers: { a: 'Reliever Bravo' } }) })} />)
    expect(screen.getByText('Reliever Bravo')).toBeInTheDocument()
    rerender(<SoundoffBoard {...props({ extras: extras({ relievers: { a: null } }) })} />)
    expect(screen.getByText('Reliever: vacant')).toBeInTheDocument()
    rerender(<SoundoffBoard {...props()} />)
    expect(screen.queryByText(/Reliever:/)).toBeNull()
  })

  // FAILS IF a day-off name in the list opens nothing, or another guard's box.
  it('opens the guard box from a name in the list', () => {
    const guards = [{ guardId: 'g7', detachmentId: 'a', dayOffId: 'off1', guardName: 'Guard Charlie', detachmentName: 'Store a', submittedAt: '2026-12-30T06:00:00+08:00', lastStart: null, lastEnd: null }]
    render(<SoundoffBoard {...props({ saGroups: [{ saKey: 'sa1', saName: 'Sa One', guards }], dayOffTotal: 1 })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Guard Charlie' }))
    expect(boxes.at(-1)).toMatchObject({ target: { guardName: 'Guard Charlie', startSoundoff: null } })
  })
})
