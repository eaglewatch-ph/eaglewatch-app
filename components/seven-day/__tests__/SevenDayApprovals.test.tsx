// 7th-Day Approvals: bulk approve and return, the SA filter and table, and the URL. Each case names the failure it catches. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { deferred, dialog, dialogBtn } from '../../../__tests__/helpers/confirm-dialog'

const m = vi.hoisted(() => ({ approve: vi.fn(), giveBack: vi.fn(), decide: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), owed: vi.fn(() => false) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: m.push, replace: m.replace, refresh: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams(window.location.search),
}))
vi.mock('@/lib/seven-day/actions', () => ({ approveSevenDayCases: m.approve, returnSevenDayCases: m.giveBack, decideSevenDay: m.decide, decideAdvance: vi.fn() }))
vi.mock('@/lib/seven-day/copy', () => ({ copySevenDay: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => m.refresh, noteServerReached: m.owed, UNSAVED_EDITS_TOAST_TEXT: 'unsaved' }))
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)

import SevenDayApprovals, { type SevenDayApprovalsProps } from '../SevenDayApprovals'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import type { OverviewDuty } from '@/lib/seven-day/overview'
import type { SevenDayDay, SevenDayGroup } from '@/lib/seven-day/types'

const ME = 'user-me'
const SUB = { id: 's1', reason_preset: 'no_reliever' as const, reason_text: 'Reliever did not report for duty.', submitted_by_login: 'user-sa', submitted_by_employee: null, on_behalf: false, created_at: '2026-10-08T01:00:00Z', submitted_by_name: 'Sample, Assistant' }
const ADMIN = sevenDayRights({ roles: ['admin'], viewSA: true, editSA: true, active: true })
const ANA = { id: 'sa-ana', name: 'Sample, Ana' }
const BEN = { id: 'sa-ben', name: 'Sample, Ben' }

const day = (id: string, over: Partial<SevenDayDay> = {}): SevenDayDay => ({
  id, work_date: '2026-10-07', detachment_id: 'det1', detachment_name: 'Store One', client_kind: 'mcdonalds', shift: 'DS', day_number: 7, status: 'for_approval', version: 3,
  pending_since: null, overdue: false, rejected: false, missing_since: null, current_submission: SUB, current_decision: null, links: [], ...over,
})
const group = (guard: string, days: SevenDayDay[], over: Partial<SevenDayGroup> = {}): SevenDayGroup => ({
  guard_id: guard, guard_full_name: `${guard}, Test`, guard_last_name: guard, guard_first_name: 'Test', guard_code: `G-${guard}`, streak_start: '2026-10-01',
  streak_bounded: true, client_kind: 'mcdonalds', first_work_date: '2026-10-07', last_work_date: '2026-10-08', day_count: days.length, repeat_this_month: 1, days, ...over,
})
const listOf = (groups: SevenDayGroup[], truncated = false) => ({
  rows: groups.map((g) => ({ key: `${g.client_kind}:${g.guard_id}:${g.streak_start}`, group: g, waitingSince: SUB.created_at })),
  totalGroups: groups.length, truncated, advance: [], advanceForApproval: 0,
})
const alpha = () => group('Alpha', [day('a')])
const noReason: OverviewDuty = { id: 'p1', client: 'mcdonalds', guardId: 'Delta', guardName: 'Delta, Test', guardFullName: 'Test Delta', guardCode: 'G-Delta', workDate: '2026-10-07', streakStart: '2026-10-01', status: 'pending_sa', submissionId: null, reason: null, relieverAsked: null, siteId: 'det1', siteName: 'Store One', siteOpen: true }
const bravo = () => group('Bravo', [day('b', { client_kind: 'planet-sports' })], { client_kind: 'planet-sports' })
/** One streak over two stores: det1 is Ana's, det2 is Ben's. */
const twoSites = () => group('Charlie', [day('c1'), day('c2', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
const SITES: [string, (typeof ANA)[]][] = [['det1', [ANA]], ['det2', [BEN]]]

const view = (over: Partial<SevenDayApprovalsProps> = {}) => (
  <SevenDayApprovals viewerId={ME} rights={ADMIN} list={listOf([alpha()])} loadError={null} legacy={{}} legacyLoadFailed={false}
    overview={[]} sasBySite={SITES} month="2026-10" months={['2026-10', '2026-09']} today="2026-10-09" initialLayout="laptop" {...over} />
)
const rows = () => [...screen.getByRole('region', { name: 'Duty cases' }).querySelectorAll<HTMLElement>('tbody[data-case]')]
const rowOf = (guard: string) => rows().find((r) => within(r).queryByText(`${guard}, Test`))!
const tick = (guard: string) => fireEvent.click(within(rowOf(guard)).getByRole('checkbox'))
const bar = () => screen.queryByRole('region', { name: 'Selected cases' })
const openBulk = () => fireEvent.click(within(bar()!).getByRole('button', { name: 'Approve selected' }))
const confirm = async () => fireEvent.click(await dialogBtn('Approve'))
const approvedRow = (id: string) => ({ outcome: 'approved' as const, rows: [{ id, status: 'approved' as const, version: 4 }] })

beforeEach(() => {
  vi.clearAllMocks()
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', '/x')
  m.approve.mockResolvedValue({ ok: true, data: [approvedRow('a')] })
  m.decide.mockResolvedValue({ ok: true, data: [] })
  m.owed.mockReturnValue(false)
})
afterEach(cleanup)

describe('what a bulk approve sends', () => {
  // A case the approver can no longer see must not be approved with the ones they can.
  it('leaves out a ticked case that a filter hides', async () => {
    render(view({ list: listOf([alpha(), bravo()]) }))
    tick('Alpha')
    tick('Bravo')
    fireEvent.change(screen.getByLabelText('Client'), { target: { value: 'planet-sports' } })
    expect(bar()).toHaveTextContent('1 case, 1 day selected')
    openBulk()
    await confirm()
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith([{ ids: ['b'], versions: [3] }]))
  })

  // Otherwise the approver confirms one thing and the days that changed under them are approved.
  it('blocks the confirm when a listed day changes while it is open', async () => {
    const r = render(view())
    tick('Alpha')
    openBulk()
    await dialog()
    r.rerender(view({ list: listOf([group('Alpha', [day('a', { version: 4 })])]) }))
    expect(screen.getByText('This list changed. Close and check it again.')).toBeInTheDocument()
    expect(await dialogBtn('Approve')).toBeDisabled()
  })

  // The action re-renders the page before it answers: that must not read as someone else's change, and the answer must still be told.
  it('does not call its own refresh a change, and reports each case afterwards', async () => {
    const answer = deferred<unknown>()
    m.approve.mockReturnValue(answer.promise)
    const r = render(view({ list: listOf([alpha(), bravo()]) }))
    tick('Alpha')
    tick('Bravo')
    openBulk()
    await confirm()
    r.rerender(view({ list: listOf([bravo()]) }))
    expect(screen.queryByText('This list changed. Close and check it again.')).not.toBeInTheDocument()
    await act(async () => answer.resolve({ ok: true, data: [approvedRow('a'), { outcome: 'refused', error: 'Changed since you ticked it.' }] }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByText('Approved 1 case.')).toBeInTheDocument()
    expect(within(rows()[0].closest('table')!).getByText('Changed since you ticked it.')).toBeInTheDocument()
    expect(within(rows()[0]).getByRole('checkbox')).not.toBeChecked()
  })

  // A day nobody has looked at must never arrive ticked.
  it('unticks a day whose version changed and leaves a new day unticked', () => {
    const second = day('a2', { work_date: '2026-10-08', day_number: 8 })
    const r = render(view({ list: listOf([group('Alpha', [day('a'), second])]) }))
    tick('Alpha')
    expect(bar()).toHaveTextContent('1 case, 2 days selected')
    r.rerender(view({ list: listOf([group('Alpha', [day('a', { version: 4 }), second, day('a3', { work_date: '2026-10-09', day_number: 9 })])]) }))
    expect(bar()).toHaveTextContent('1 case, 1 day selected')
    expect(within(rows()[0]).getByText('1 of 3 days ticked')).toBeInTheDocument()
  })

  // The database refuses the approver's own reason, so it must never be part of the tick.
  it("leaves the viewer's own day out of a ticked case", async () => {
    const own = day('a2', { work_date: '2026-10-08', day_number: 8, current_submission: { ...SUB, id: 's2', submitted_by_login: ME } })
    render(view({ list: listOf([group('Alpha', [day('a'), own])]) }))
    tick('Alpha')
    openBulk()
    await confirm()
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith([{ ids: ['a'], versions: [3] }]))
  })
})

describe("an SA's \"Tick all\"", () => {
  const tickAll = (sa: { name: string }) => screen.getByRole('checkbox', { name: `Tick all cases of ${sa.name}` })
  const two = (first: string, second: string, over: Partial<SevenDayDay> = {}) => [day(first, over), day(second, { ...over, work_date: '2026-10-08', day_number: 8 })]

  // It must not reach another SA's case, the viewer's own reason, or a case set aside under "Choose days".
  it("sends exactly that SA's visible cases", async () => {
    const own = { ...SUB, id: 's2', submitted_by_login: ME }
    render(view({ list: listOf([
      alpha(),
      group('Bravo', two('b1', 'b2')),
      group('Echo', [day('e', { current_submission: own })]),
      group('Foxtrot', [day('f1'), day('f2', { work_date: '2026-10-08', day_number: 8, current_submission: own })]),
      group('Golf', [day('g', { detachment_id: 'det2' })]),
    ]) }))
    fireEvent.click(within(rowOf('Bravo')).getByRole('button', { name: 'Choose days' }))
    fireEvent.click(tickAll(ANA))
    expect(tickAll(ANA)).toBeChecked()
    openBulk()
    await confirm()
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith([{ ids: ['a'], versions: [3] }, { ids: ['f1'], versions: [3] }]))
  })

  // Past the most one approval takes, the bulk button is off and the approver has to untick cases one by one.
  it('stops at 50 cases across SAs, and unticks on the next click', () => {
    const many = (prefix: string, n: number, over: Partial<SevenDayDay> = {}) =>
      Array.from({ length: n }, (_, i) => group(`${prefix}${String(i).padStart(2, '0')}`, [day(`${prefix}${i}`, over)]))
    render(view({ list: listOf([...many('Ana', 51), ...many('Ben', 2, { detachment_id: 'det2' })]) }))
    fireEvent.click(tickAll(ANA))
    expect(bar()).toHaveTextContent('50 cases, 50 days selected')
    expect(tickAll(ANA)).toBePartiallyChecked()
    expect(tickAll(BEN)).toBeDisabled()
    expect(screen.getAllByText(/One approval takes up to 50 cases/)).toHaveLength(2)
    fireEvent.click(tickAll(ANA))
    expect(bar()).not.toBeInTheDocument()
  })
})

describe('a case shown under two SAs with "Choose days" open', () => {
  const choose = () => fireEvent.click(within(rows()[0]).getByRole('button', { name: 'Choose days' }))
  const sa = (id: string) => fireEvent.change(screen.getByLabelText('Security Assistant'), { target: { value: id } })

  // A tick on the other copy would read as selected while the bar and the confirm leave the case out.
  it('offers no tick on either copy', () => {
    render(view({ list: listOf([twoSites()]) }))
    choose()
    expect(rows()).toHaveLength(2)
    expect(screen.queryByRole('checkbox', { name: /^Select/ })).not.toBeInTheDocument()
  })

  // The other SA's day, hidden while "Choose days" was opened, must not come back ticked and join the bulk approval.
  it('leaves nothing of the case ticked after it is closed', () => {
    // Two of Ana's days, so "Choose days" is offered under her filter.
    const days = [day('c1'), day('c2', { detachment_id: 'det2' }), day('c3', { work_date: '2026-10-09', day_number: 9 })]
    render(view({ list: listOf([group('Charlie', days)]) }))
    tick('Charlie')
    sa(ANA.id)
    choose()
    sa('')
    fireEvent.click(screen.getAllByRole('button', { name: 'Close day choice' })[0])
    expect(bar()).not.toBeInTheDocument()
  })
})

describe('a bulk approve that does not come back clean', () => {
  const approveAlpha = async () => {
    render(view())
    tick('Alpha')
    openBulk()
    await confirm()
  }

  // The refresh is deferred when the server cannot be reached: saying it ran makes the stale rows read as "it did not save".
  it('does not claim the list was refreshed when the answer is lost', async () => {
    m.approve.mockRejectedValue(new Error('network'))
    await approveAlpha()
    const notice = await screen.findByText(/could not confirm 1/)
    expect(notice).toHaveTextContent('Reload the page and check the list before trying again.')
    expect(notice).not.toHaveTextContent(/refreshed|Approved/)
  })

  // A returned error revalidates nothing: a refresh owed by an earlier lost run would be dropped and the stale list stay up.
  it('runs the refresh an earlier lost run left owed when an error is returned', async () => {
    m.owed.mockReturnValue(true)
    m.approve.mockResolvedValue({ error: 'Nothing was approved.' })
    await approveAlpha()
    await screen.findByText('Nothing was approved.')
    expect(m.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('a bulk return', () => {
  const NOTE = 'Please name the reliever who was absent.'
  const returnedRow = (id: string) => ({ outcome: 'returned' as const, rows: [{ id, status: 'returned' as const, version: 4 }] })
  const openReturn = () => fireEvent.click(within(bar()!).getByRole('button', { name: 'Return selected' }))
  const noteField = async () => within(await dialog()).getByLabelText('Note (shown to the SA)')
  const type = async (value: string) => fireEvent.change(await noteField(), { target: { value } })
  const send = async (cases = '1 case') => fireEvent.click(await dialogBtn(`Return ${cases}`))
  const cancel = async () => fireEvent.click(await dialogBtn('Cancel'))

  // A note sent per case could differ or go twice, a return could be told as an approval, and the case left over would need its note typed again.
  it('sends the ticked cases one note once, says "Returned", and keeps the note for the case left over', async () => {
    const answer = { ok: true, data: [returnedRow('a'), { outcome: 'refused', error: 'Changed since you ticked it.' }] }
    m.giveBack.mockResolvedValue(answer)
    render(view({ list: listOf([alpha(), bravo()]) }))
    tick('Alpha')
    tick('Bravo')
    openReturn()
    await type('too short')
    expect(await dialogBtn('Return 2 cases')).toBeDisabled()
    await type(NOTE)
    await send('2 cases')
    expect(await screen.findByText('Returned 1 case.')).toBeInTheDocument()
    expect(screen.getByText('1 not returned.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/Approved \d|not approved/)
    expect(m.giveBack).toHaveBeenCalledExactlyOnceWith([{ ids: ['a'], versions: [3] }, { ids: ['b'], versions: [3] }], NOTE)
    expect(m.approve).not.toHaveBeenCalled()
    // The returned case left the list.
    expect(rows()).toHaveLength(1)
    tick('Bravo')
    openReturn()
    expect(await noteField()).toHaveValue(NOTE)
  })

  // Typed again after every hiccup, or re-sent to cases that may already be returned; or left over to go out with the next, unrelated return.
  it('keeps the note after a returned error and a lost answer, locks the lost send, and clears it once every case is returned', async () => {
    m.giveBack.mockResolvedValueOnce({ error: 'Nothing was returned. slow down' }).mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ok: true, data: [returnedRow('a')] })
    render(view({ list: listOf([alpha(), bravo()]) }))
    tick('Alpha')
    openReturn()
    await type(NOTE)
    await send()
    expect(await within(await dialog()).findByText('Nothing was returned. slow down')).toBeInTheDocument()
    expect(await noteField()).toHaveValue(NOTE)

    await send()
    expect(await within(await dialog()).findByText(/could not confirm 1/)).toBeInTheDocument()
    expect(await noteField()).toHaveValue(NOTE)
    expect(await dialogBtn('Return 1 case')).toBeDisabled()
    expect(m.refresh).toHaveBeenCalledTimes(1)

    await cancel()
    expect(bar()).not.toBeInTheDocument()
    tick('Alpha')
    openReturn()
    expect(await noteField()).toHaveValue(NOTE)
    await send()
    expect(await screen.findByText('Returned 1 case.')).toBeInTheDocument()
    tick('Bravo')
    openReturn()
    expect(await noteField()).toHaveValue('')
  })

  // Backing out must not return anything, nor cost the approver the note.
  it('sends nothing on Cancel and keeps the note', async () => {
    render(view())
    tick('Alpha')
    openReturn()
    await type(NOTE)
    await cancel()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(m.giveBack).not.toHaveBeenCalled()
    openReturn()
    expect(await noteField()).toHaveValue(NOTE)
  })
})

describe('the row buttons', () => {
  // Under Ana's filter the row shows her store only: approving must not reach Ben's day.
  it("act only on the filtered SA's days", async () => {
    render(view({ list: listOf([twoSites()]) }))
    fireEvent.change(screen.getByLabelText('Security Assistant'), { target: { value: ANA.id } })
    fireEvent.click(within(rows()[0]).getByRole('button', { name: 'Approve' }))
    await confirm()
    await waitFor(() => expect(m.decide).toHaveBeenCalledWith(['c1'], [3], 'approved', null))
  })

  // With every day unticked there is nothing to decide; a button that still acts would decide days the approver set aside.
  it('are off when "Choose days" has no day ticked', () => {
    render(view({ list: listOf([twoSites()]) }))
    fireEvent.change(screen.getByLabelText('Security Assistant'), { target: { value: '' } })
    const row = () => rows()[0]
    fireEvent.click(within(row()).getByRole('button', { name: 'Choose days' }))
    fireEvent.click(within(row().parentElement!).getAllByRole('checkbox', { name: 'Choose 2026-10-07' })[0])
    fireEvent.click(within(row().parentElement!).getAllByRole('checkbox', { name: 'Choose 2026-10-08' })[0])
    for (const name of ['Approve', 'Reject', 'Return']) expect(within(row()).getByRole('button', { name })).toBeDisabled()
    expect(within(row()).queryByRole('checkbox', { name: /^Select/ })).not.toBeInTheDocument()
  })
})

describe('the order of the SAs', () => {
  const sas = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
  const filedAt = (guard: string, at: string, site: string) => group(guard, [day(guard, { detachment_id: site, current_submission: { ...SUB, id: `s-${guard}`, created_at: at } })])

  // Most cases first would bury the one old case an approver has kept waiting.
  it('puts the oldest wait first in Waiting, and says how many and how long', () => {
    const groups = [filedAt('Bravo', '2026-10-08T01:00:00Z', 'det2'), filedAt('Echo', '2026-10-07T01:00:00Z', 'det2'), filedAt('Alpha', '2026-09-28T01:00:00Z', 'det1')]
    render(view({ list: { ...listOf(groups), rows: groups.map((g) => ({ key: g.guard_id, group: g, waitingSince: g.days[0].current_submission!.created_at })) } }))
    expect(sas()).toEqual([`${ANA.name} · 1 case, oldest 11 days`, `${BEN.name} · 2 cases, oldest 2 days`])
  })

  it('keeps most cases first in the read-only lists', () => {
    const returned = (id: string, site: string): OverviewDuty => ({ ...noReason, id, guardId: id, status: 'returned', siteId: site })
    render(view({ overview: [returned('one', 'det1'), returned('two', 'det2'), returned('three', 'det2')] }))
    fireEvent.click(screen.getByRole('button', { name: /^Returned\s*3$/ }))
    expect(sas()).toEqual([BEN.name, ANA.name])
  })
})

describe('the numbers', () => {
  // A count that opens a list of another size sends the approver looking for cases that are not there.
  it('open exactly the cases a table count names', () => {
    render(view({ list: listOf([alpha(), bravo(), group('Echo', [day('e', { detachment_id: 'det2' })])]), overview: [noReason] }))
    const table = screen.getByRole('region', { name: 'Per Security Assistant' }).querySelector('table')!
    fireEvent.click(within(table).getByRole('button', { name: `Waiting, ${ANA.name}: 2` }))
    expect(rows()).toHaveLength(2)
    fireEvent.click(within(table).getByRole('button', { name: `No reason, ${ANA.name}: 1` }))
    expect(screen.getByRole('region', { name: 'No reason yet cases' }).querySelectorAll('tr[data-case]')).toHaveLength(1)
  })

  // A full-name search that finds only the waiting case shows 0 elsewhere, which reads as "nothing there".
  it('find a guard by full name in every status, not only in Waiting', () => {
    render(view({ overview: [noReason] }))
    fireEvent.change(screen.getByLabelText('Search guard'), { target: { value: 'test delta' } })
    expect(screen.getByRole('button', { name: /^No reason\s*1$/ })).toBeInTheDocument()
  })

  // A cut list must not claim a minimum: days may also have been decided since it was read.
  it('say only what is shown when the list was cut', () => {
    render(view({ list: listOf([alpha()], true) }))
    expect(screen.getByRole('button', { name: /^Waiting\s*1 shown$/ })).toBeInTheDocument()
    expect(screen.getByText(/may be incomplete or have changed/)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/at least/i)
  })

  // A failed read shown as 0 reads as "nothing to do".
  it('say "Not available", never zero, when the totals were not read', () => {
    render(view({ overview: null }))
    for (const name of [/^No reason/, /^Returned/, /^Approved/, /^Rejected/]) expect(screen.getByRole('button', { name })).toHaveTextContent('Not available')
    expect(screen.getByRole('button', { name: /^Waiting\s*1 case/ })).toHaveTextContent('1 case, 1 day')
  })
})

describe('the URL', () => {
  // The SA write lands while the month navigation is in flight; Back must bring the filter and the list back together.
  it('re-reads the SA filter on Back after a month change', async () => {
    render(view({ list: listOf([alpha(), group('Echo', [day('e', { detachment_id: 'det2' })])]) }))
    fireEvent.change(screen.getByLabelText('Month of approved and rejected duties'), { target: { value: '2026-09' } })
    expect(m.push).toHaveBeenCalledWith('/x?month=2026-09', { scroll: false })
    fireEvent.change(screen.getByLabelText('Security Assistant'), { target: { value: ANA.id } })
    expect(m.replace).toHaveBeenCalledWith(`/x?month=2026-09&sa=${ANA.id}`, { scroll: false })
    expect(rows()).toHaveLength(1)
    // Back: the browser is on the first URL again.
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(screen.getByLabelText('Security Assistant')).toHaveValue('')
    expect(rows()).toHaveLength(2)
  })
})
