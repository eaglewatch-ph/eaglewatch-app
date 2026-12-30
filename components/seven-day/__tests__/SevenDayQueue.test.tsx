// The 7th-Day Duty tab as a viewer sees it. Each case names the failure it catches: a button shown to someone the matrix refuses, a form that
// lets a too-short reason or an empty note reach the server, a send of something the person did not see (or called sent when it was not), a
// deep link that vanishes outside the filter, a history that drops its old reasons, and a load failure that reads as an empty queue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '../../../__tests__/helpers/confirm-dialog'

const m = vi.hoisted(() => ({
  submitSevenDayCases: vi.fn(), decideSevenDay: vi.fn(), submitAdvance: vi.fn(), resubmitAdvance: vi.fn(), decideAdvance: vi.fn(),
  safeRefresh: vi.fn(), copySevenDay: vi.fn(), copyBulk: vi.fn(), writeParams: vi.fn(), search: '',
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams(m.search) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: m.writeParams }) }))
vi.mock('@/lib/seven-day/actions', () => ({ submitSevenDayCases: m.submitSevenDayCases, decideSevenDay: m.decideSevenDay, submitAdvance: m.submitAdvance, resubmitAdvance: m.resubmitAdvance, decideAdvance: m.decideAdvance }))
vi.mock('@/lib/seven-day/copy', () => ({ copySevenDay: m.copySevenDay, copySevenDayBulk: m.copyBulk }))
vi.mock('@/lib/export-xlsx', () => ({ exportRowsToXlsx: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn(), captureExceptionLazy: vi.fn() }))
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => m.safeRefresh, noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: 'unsaved' }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => <div data-testid="detachment-picker" /> }))

import SevenDayQueue, { type SevenDayQueueProps } from '../SevenDayQueue'
import SevenDayApprovals from '../SevenDayApprovals'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { formatSevenDayCopy } from '@/lib/seven-day/format-copy'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { SevenDayAdvance, SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'

const ME = 'user-me'
const SUB = { id: 's1', reason_preset: 'no_reliever' as const, reason_text: 'Reliever did not report for duty.', reliever_asked: true, submitted_by_login: 'user-sa', submitted_by_employee: null, on_behalf: false, created_at: '2026-10-08T01:00:00Z', submitted_by_name: 'Cruz, Ana' }
const DEC = { id: 'd1', submission_id: 's1', outcome: 'returned' as const, note: 'Name the reliever please', decided_by_login: 'user-adm', decided_by_employee: null, created_at: '2026-10-08T02:00:00Z', decided_by_name: 'Sample, Approver' }

const day = (id: string, status: SevenDayStatus, over: Partial<SevenDayDay> = {}): SevenDayDay => ({
  id, work_date: '2026-10-07', detachment_id: 'det1', detachment_name: 'Store One', client_kind: 'mcdonalds', shift: 'DS', day_number: 7, status, version: 3,
  pending_since: null, overdue: false, rejected: false, missing_since: null, current_submission: null, current_decision: null, links: [], ...over,
})
const group = (days: SevenDayDay[], over: Partial<SevenDayGroup> = {}): SevenDayGroup => ({
  guard_id: 'g1', guard_full_name: 'Dela Cruz, Juan', guard_last_name: 'Dela Cruz', guard_first_name: 'Juan', guard_code: 'G-0001', streak_start: '2026-10-01',
  streak_bounded: true, client_kind: 'mcdonalds', first_work_date: '2026-10-07', last_work_date: '2026-10-07', day_count: days.length, repeat_this_month: 1, days, ...over,
})
const pageOf = (groups: SevenDayGroup[], advance: SevenDayAdvance[] = []) => ({
  groups, total_groups: groups.length, advance_total: advance.length, advance,
  counts: { by_status: { pending_sa: 0, for_approval: 0, returned: 0, approved: 0, rejected: 0, void: 0 }, overdue: 0, advance_for_approval: 0 },
})
const SA = sevenDayRights({ roles: ['sa'], viewSA: true, editSA: true, active: true })
const ADMIN = sevenDayRights({ roles: ['admin'], viewSA: true, editSA: true, active: true })

type Over = Partial<SevenDayQueueProps> & { advance?: SevenDayAdvance[] }
const FILTERS = { status: '', sa: '', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 }
const openOf = (groups: SevenDayGroup[], advance: SevenDayAdvance[] = [], truncated = false) => ({ groups, truncated, advance, advanceTotal: advance.length })
const propsOf = (over: Partial<SevenDayQueueProps> = {}): SevenDayQueueProps => ({
  clientKind: 'mcdonalds', today: '2026-10-09', viewerId: ME, rights: SA, open: openOf([]), openError: null, page: pageOf([]), loadError: null,
  fileSites: null, ownList: true, linkedGroup: null, caseRequested: false, legacy: {}, linkedLoadFailed: false, legacyLoadFailed: false, saSites: null,
  dutyWarnings: [], warningsLoadFailed: false, saOptions: [], canFilterBySa: false, filters: FILTERS, initialLayout: 'phone', payroll: { batches: [], loadError: null }, ...over,
})
function renderQueue(over: Partial<SevenDayQueueProps> = {}) {
  const view = render(<SevenDayQueue {...propsOf(over)} />)
  return { ...view, again: (next: Partial<SevenDayQueueProps>) => view.rerender(<SevenDayQueue {...propsOf({ ...over, ...next })} />) }
}
const names = () => screen.queryAllByRole('button').map((b) => b.textContent)
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const toFiled = () => click(/^Filed/)
const chooseDays = () => click('Choose days')
const toTodo = () => click(/^To do/)
const comingUp = () => click(/^Coming up/)
const tickOf = (name: string) => screen.getByRole('checkbox', { name: `Tick ${name}` })
const form = () => screen.findByRole('dialog')
const pick = (dlg: HTMLElement, reason: string) => fireEvent.click(within(dlg).getByRole('radio', { name: reason }))
const typed = (dlg: HTMLElement, value: string) => fireEvent.change(within(dlg).getByRole('textbox'), { target: { value } })
const send = (dlg: HTMLElement) => fireEvent.click(within(dlg).getByRole('button', { name: 'Send' }))
const filedRow = (id: string, version = 4) => ({ outcome: 'filed' as const, rows: [{ id, status: 'for_approval' as const, version }] })
const answer = (...data: unknown[]) => m.submitSevenDayCases.mockResolvedValue({ ok: true, data })
const sent = () => m.submitSevenDayCases.mock.calls[0][0]

/** A guard of their own: ids are the day id with a prefix, so each case is its own row. */
const guard = (n: number, last: string, days: SevenDayDay[]) => group(days, {
  guard_id: `g${n}`, guard_code: `G-000${n}`, guard_last_name: last, guard_first_name: 'Test', guard_full_name: `${last}, Test`,
})
const open7 = (id: string, over: Partial<SevenDayDay> = {}) => day(id, 'pending_sa', { work_date: '2026-10-08', ...over })
/** Day 7 filed on the 7th, day 8 open yesterday: "is the reason the same?". */
const stillOn = (n: number, last: string, sub: Partial<typeof SUB> = {}) => guard(n, last, [
  day(`f${n}`, 'approved', { current_submission: { ...SUB, id: `s${n}`, ...sub } }),
  open7(`o${n}`, { day_number: 8 }),
])

beforeEach(() => { vi.clearAllMocks(); document.cookie = 'ew_layout=; Path=/; Max-Age=0'; m.search = ''; window.history.replaceState(null, '', '/x'); answer(filedRow('a')) })
afterEach(cleanup)

describe('buttons follow the matrix', () => {
  it('lets an SA give a reason on an open case and shows no decide button on a filed one', () => {
    renderQueue({ open: openOf([group([day('a', 'pending_sa')])]), page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' })]) })
    expect(names()).toContain('Give a reason')
    toFiled()
    expect(names()).not.toContain('Approve')
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull()
  })

  it('shows an approver Approve / Return / Reject on a filed case, and Give a reason on an open one (an admin files on behalf of the SA)', () => {
    renderQueue({ rights: ADMIN, open: openOf([group([day('a', 'pending_sa')])]), page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' })]) })
    expect(names()).toContain('Give a reason')
    toFiled()
    expect(names()).toEqual(expect.arrayContaining(['Approve', 'Return', 'Reject']))
  })

  const warn = { guardId: 'g3', guardName: 'Reyes, Carlo', guardCode: 'G-0003', detachmentId: 'det1', detachmentName: 'Store One', saName: null, currentStreak: 6, latestWorkDate: '2026-10-08', shift: 'DS' }
  const adv = (status: SevenDayAdvance['status']): SevenDayAdvance => ({
    id: 'r1', guard_id: 'g4', guard_full_name: 'Ramos, Dina', guard_code: 'G-0004', expected_date: '2026-10-10', expected_streak_start: '2026-10-04', detachment_id: 'det1', client_kind: 'mcdonalds',
    status, version: 2, created_at: '2026-10-08T01:00:00Z', current_submission: SUB, current_decision: status === 'returned' ? DEC : null,
  })

  it('with the switch off, shows no write button that the database refuses, and still lists the cases', () => {
    const writes = ['Give a reason', 'Fix the reason', 'Change', 'Tick all', 'Tick a guard first', 'Approve', 'Return', 'Reject', 'Reopen', 'Request ahead', 'Resubmit']
    // an approved day decided by another login: the only day that offers Reopen (to an approver), so the Reopen check below can go red
    const approved = day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other' } })
    const open = [group([open7('a')]), stillOn(5, 'Confirm'), guard(6, 'Back', [day('r', 'returned', { current_submission: SUB, current_decision: DEC })])]
    const filed = [group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' }), group([approved], { guard_id: 'g3' })]
    for (const [roles, request] of [[['sa'], adv('returned')], [['admin'], adv('for_approval')]] as const) {
      cleanup()
      const rights = sevenDayRights({ roles: [...roles], viewSA: true, editSA: true, active: false })
      renderQueue({ rights, dutyWarnings: [warn], open: openOf(open, [request]), page: pageOf(filed) })
      comingUp()
      const check = () => {
        for (const w of writes) expect(names()).not.toContain(w)
        expect(names().filter((n) => n?.startsWith('Same reason'))).toEqual([])
        expect(screen.queryByRole('checkbox', { name: /^(Tick|Select) / })).toBeNull()
      }
      check()
      expect(screen.getByText('Confirm, Test')).toBeInTheDocument()
      toFiled()
      check()
      expect(screen.getAllByText('Dela Cruz, Juan', { exact: false }).length).toBeGreaterThan(0)
    }
  })

  it('shows a supervisor the blocks with no tick, Change or button', () => {
    const rights = sevenDayRights({ roles: ['supervisor'], viewSA: false, editSA: false, active: true })
    renderQueue({ rights, ownList: false, open: openOf([group([open7('a')]), stillOn(5, 'Confirm')]) })
    expect(screen.getByText('Confirm today', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Needs a reason', { exact: false })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /^Tick / })).toBeNull()
    for (const w of ['Change', 'Give a reason', 'Tick all', 'Tick a guard first']) expect(names()).not.toContain(w)
    expect(names().filter((n) => n?.startsWith('Same reason'))).toEqual([])
  })

  // A reason sent wrong stays wrong if its author has no way to it; a supervisor or a day not yet re-read must not offer a write that is refused.
  it('offers "Change the reason" on a waiting case to who may file it: the main button for an SA, the menu beside Approve for an approver', () => {
    const waiting = pageOf([group([day('b', 'for_approval', { current_submission: SUB })])])
    const offered = (over: Partial<SevenDayQueueProps>) => {
      cleanup()
      renderQueue({ page: waiting, ...over })
      toFiled()
      return names().filter((n) => n === 'Change the reason').length
    }
    expect(offered({})).toBe(1)
    expect(offered({ rights: sevenDayRights({ roles: ['supervisor'], viewSA: false, editSA: false, active: true }) })).toBe(0)
    expect(offered({ fileSites: ['elsewhere'] })).toBe(0)
    expect(offered({ page: pageOf([group([day('b', 'for_approval')])]) })).toBe(0)
    expect(offered({ page: pageOf([group([day('c', 'approved', { current_submission: SUB })])]) })).toBe(0)
    expect(offered({ rights: ADMIN })).toBe(1)
    expect(names()).toContain('Approve')
  })

  it('hides the decide buttons on a day whose justification is the viewer\'s own', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: { ...SUB, submitted_by_login: ME } })])]) })
    toFiled()
    expect(names()).not.toContain('Approve')
    expect(names()).not.toContain('Reject')
    expect(screen.getByText('You filed this reason: another approver must decide it.')).toBeInTheDocument()
  })

  // Just filed and not re-read: the day has no submission yet, but it is the filer's own and the database refuses their decision (P0403).
  it('shows the admin who just filed a linked case no decision before the day is re-read', async () => {
    renderQueue({ rights: ADMIN, ownList: false, caseRequested: true, linkedGroup: group([open7('a')]) })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('For approval', { exact: true })).toBeInTheDocument()
    for (const w of ['Approve', 'Return', 'Reject']) expect(names()).not.toContain(w)
  })

  it('offers Reopen on an approved day to another approver, but not to the one who approved it', () => {
    const approved = day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: ME } })
    renderQueue({ rights: ADMIN, page: pageOf([group([approved])]) })
    toFiled()
    expect(names()).not.toContain('Reopen')
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([{ ...approved, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other' } }])]) })
    toFiled()
    expect(names()).toContain('Reopen')
  })

  // A second login of the same employee: the login ids differ, the database still refuses the decision (P0403), so only its flag can say so.
  it("does not let the viewer select or decide a day the database calls their own, whatever login filed it", () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: true } })])]) })
    toFiled()
    chooseDays()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeDisabled()
    expect(names()).not.toContain('Approve')
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([
      day('b', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: false } }),
      day('c', 'for_approval', { work_date: '2026-10-08', day_number: 8, current_submission: { ...SUB, viewer_is_submitter: false } }),
    ])]) })
    toFiled()
    chooseDays()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeEnabled()
    expect(names()).toContain('Approve')
  })

  it('does not offer Reopen when the database calls the decision the viewer\'s own, whatever login made it', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other', viewer_is_decider: true } })])]) })
    toFiled()
    expect(names()).not.toContain('Reopen')
  })

  // One case the database would refuse whole must not block the others of the same send.
  it('keeps a case with more than 100 open days out of the send, and sends the normal one', async () => {
    const many = Array.from({ length: 101 }, (_, i) => open7(`d${i}`))
    renderQueue({ open: openOf([group(many), guard(2, 'Normal', [open7('n')])]) })
    expect(screen.getByText('Too many days. Contact an admin.')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Tick Dela Cruz, Juan' })).toBeNull()
    click('Tick all')
    click('Give a reason for 1 guard')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['n'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  it('marks a repeat guard and an uncertain start', () => {
    renderQueue({ open: openOf([group([day('a', 'pending_sa')], { repeat_this_month: 3, streak_bounded: false })]) })
    expect(screen.getByText('3+ streaks this month')).toBeInTheDocument()
    expect(screen.getByText('Start uncertain')).toBeInTheDocument()
  })
})

describe('the forms block bad input before the server', () => {
  // Emergency says nothing about what happened; "Client request" says enough on its own.
  it('needs words for Emergency and none for Client request, then sends the days with their versions', async () => {
    renderQueue({ open: openOf([group([day('a', 'pending_sa')])]) })
    click('Give a reason')
    const dlg = await form()
    const submit = within(dlg).getByRole('button', { name: 'Send' })
    expect(submit).toBeDisabled()
    pick(dlg, 'Client request')
    expect(submit).toBeEnabled()
    typed(dlg, 'too short')
    expect(within(dlg).getByText('Write at least 10 letters, or leave it empty.')).toBeInTheDocument()
    expect(submit).toBeDisabled()
    typed(dlg, '')
    pick(dlg, 'Emergency')
    expect(within(dlg).getByLabelText('What happened? (required, at least 10 letters)')).toBeInTheDocument()
    expect(submit).toBeDisabled()
    typed(dlg, 'Typhoon closed the road to the relief post.')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'emergency', text: 'Typhoon closed the road to the relief post.', asked: null }]))
  })

  // Sent without an answer the question is lost; sent on another reason the database refuses it.
  it('keeps Send off until the reliever question is answered, sends the answer, and none after switching reason', async () => {
    renderQueue({ open: openOf([group([day('a', 'pending_sa')])]) })
    click('Give a reason')
    const dlg = await form()
    const submit = within(dlg).getByRole('button', { name: 'Send' })
    const question = () => within(dlg).queryByRole('group', { name: 'Did you ask for a reliever? (required)' })
    expect(question()).toBeNull()
    pick(dlg, 'No reliever available')
    expect(submit).toBeDisabled()
    for (const name of ['Yes', 'No']) expect(within(question()!).getByRole('radio', { name })).not.toBeChecked()
    pick(dlg, 'No')
    expect(submit).toBeEnabled()
    pick(dlg, 'Client request')
    expect(question()).toBeNull()
    pick(dlg, 'No reliever available')
    expect(within(question()!).getByRole('radio', { name: 'No' })).toBeChecked()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  // An old reason carried over unasked would be filed unanswered again.
  it('asks when the reason it starts from has no answer, and sends the one given', async () => {
    const approved = day('a', 'approved', { current_submission: { ...SUB, reliever_asked: null } as typeof SUB })
    renderQueue({ open: openOf([group([approved, day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8 })])]) })
    expect(screen.queryByText(/Confirm today/)).toBeNull()
    click('Give a reason')
    const dlg = await form()
    expect(within(dlg).getByRole('radio', { name: 'No reliever available' })).toBeChecked()
    expect(within(dlg).getByRole('button', { name: 'Send' })).toBeDisabled()
    pick(dlg, 'Yes')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['b'], versions: [3], preset: 'no_reliever', text: 'Reliever did not report for duty.', asked: true }]))
  })

  it('lets the SA choose the days of one case, and sends none when none is left', async () => {
    renderQueue({ open: openOf([group([open7('a', { work_date: '2026-10-07' }), open7('b', { day_number: 8 })])]) })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    const boxes = within(within(dlg).getByRole('group', { name: 'Which days?' })).getAllByRole('checkbox')
    // One site: the header names it once, the boxes do not repeat it.
    for (const box of boxes) expect(box).not.toHaveAccessibleName(/Store One/)
    fireEvent.click(boxes[0])
    fireEvent.click(boxes[1])
    expect(within(dlg).getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.click(boxes[1])
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['b'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  it('pre-fills an extension day with the streak\'s last reason', async () => {
    const approved = day('a', 'approved', { current_submission: SUB })
    renderQueue({ open: openOf([group([approved, day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8 })])]) })
    click('Change')
    const dlg = await form()
    expect(within(dlg).getByRole('textbox')).toHaveValue('Reliever did not report for duty.')
    expect(within(dlg).getByRole('radio', { name: 'No reliever available' })).toBeChecked()
  })

  it('shows the manager\'s note on a returned case, in the list and in its form, with the old reason filled in', async () => {
    renderQueue({ open: openOf([group([day('a', 'returned', { current_submission: SUB, current_decision: DEC })])]) })
    expect(screen.getByText(/Manager's note: Name the reliever please/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /^Tick / })).toBeNull()
    click('Fix the reason')
    const dlg = await form()
    expect(within(dlg).getByTestId('return-note')).toHaveTextContent('Returned: Name the reliever please')
    expect(within(dlg).getByRole('textbox')).toHaveValue('Reliever did not report for duty.')
  })

  it('needs a note to Return and to Reopen', async () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    toFiled()
    click('Return')
    const dlg = await form()
    expect(within(dlg).getByRole('button', { name: 'Return' })).toBeDisabled()
    fireEvent.change(within(dlg).getByLabelText(/Note/), { target: { value: 'Name the reliever please' } })
    expect(within(dlg).getByRole('button', { name: 'Return' })).toBeEnabled()
  })

  it('sends Approve only after a confirm dialog, and Reject needs a note', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'b', status: 'approved', version: 4 }] })
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    toFiled()
    click('Approve')
    expect(m.decideSevenDay).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['b'], [3], 'approved', null))
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    toFiled()
    click('Reject')
    expect(await dialogBtn('Reject')).toBeDisabled()
  })
})

describe('what is sent is what the person saw', () => {
  // A streak over two SAs' sites: another SA's day must neither be counted nor filed.
  it('lists and sends only the days at the viewer\'s own sites', async () => {
    renderQueue({ fileSites: ['det1'], open: openOf([group([open7('a', { work_date: '2026-10-07' }), open7('b', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])]) })
    expect(screen.getByText('1 case, 1 day')).toBeInTheDocument()
    expect(screen.queryByText(/Store Two/)).toBeNull()
    click('Tick all')
    click('Give a reason for 1 guard')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  // One reason copied to every guard would put the wrong words on record.
  it('files each guard\'s OWN last reason on "Same reason", ticked from the start', async () => {
    answer(filedRow('o1'), filedRow('o2'))
    renderQueue({ open: openOf([
      stillOn(1, 'Alpha', { reason_text: 'Reliever Alpha did not report.' }),
      stillOn(2, 'Bravo', { reason_preset: 'client_request' as never, reason_text: 'Client request', reliever_asked: null as never }),
    ]) })
    expect(tickOf('Alpha, Test')).toBeChecked()
    click('Same reason for 2 guards')
    await waitFor(() => expect(sent()).toEqual([
      { ids: ['o1'], versions: [3], preset: 'no_reliever', text: 'Reliever Alpha did not report.', asked: true },
      { ids: ['o2'], versions: [3], preset: 'client_request', text: 'Client request', asked: null },
    ]))
    expect(await screen.findByText('Sent for approval: 2 guards.')).toBeInTheDocument()
  })

  // For an admin one tap would file for everybody, and the filer may not approve it afterwards.
  it('starts an admin\'s list unticked', () => {
    renderQueue({ rights: ADMIN, ownList: false, open: openOf([stillOn(1, 'Alpha')]) })
    expect(tickOf('Alpha, Test')).not.toBeChecked()
    expect(button('Tick a guard first')).toBeDisabled()
  })

  it('with a site filter on, lists and sends only that site\'s days of a streak that spans sites', async () => {
    const g = group([open7('a', { work_date: '2026-10-07' }), open7('b', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
    renderQueue({ open: openOf([g]), filters: { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' } })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  // Saying "3 sent" for a send with a refusal would leave that guard's reason unfiled and forgotten.
  it('names the one refused case of three, keeps it ticked, and never says 3 were sent', async () => {
    answer(filedRow('o1'), { outcome: 'refused', error: "You can't file a reason for this case." }, filedRow('o3'))
    renderQueue({ open: openOf([stillOn(1, 'Alpha'), stillOn(2, 'Bravo'), stillOn(3, 'Charlie')]) })
    click('Same reason for 3 guards')
    expect(await screen.findByText("Not sent: Bravo, Test: You can't file a reason for this case.")).toBeInTheDocument()
    expect(screen.getByText('Sent for approval: 2 guards.')).toBeInTheDocument()
    expect(screen.queryByText(/3 guards/)).toBeNull()
    expect(tickOf('Bravo, Test')).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: 'Tick Alpha, Test' })).toBeNull()
    expect(button('Same reason for 1 guard')).toBeEnabled()
  })

  it('leaves the other day in the list after one of two is filed, unticked', async () => {
    answer(filedRow('a'))
    renderQueue({ open: openOf([group([open7('a', { work_date: '2026-10-07' }), open7('b', { day_number: 8 })])]) })
    fireEvent.click(tickOf('Dela Cruz, Juan'))
    click('Give a reason for 1 guard')
    const dlg = await form()
    pick(dlg, 'Client request')
    fireEvent.click(within(within(dlg).getByRole('group', { name: 'Which days?' })).getAllByRole('checkbox')[1])
    send(dlg)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('1 case, 1 day')).toBeInTheDocument()
    expect(tickOf('Dela Cruz, Juan')).not.toBeChecked()
  })

  // A lost answer: nothing may be called sent, and a day that arrives afterwards must not go out on the next tap unseen.
  it('keeps the form after a rejected call, names nobody as sent, and unticks a case that got a new day', async () => {
    m.submitSevenDayCases.mockRejectedValue(new Error('network'))
    const before = stillOn(1, 'Alpha')
    const view = renderQueue({ open: openOf([before]) })
    click('Change')
    const dlg = await form()
    send(dlg)
    expect(await within(dlg).findByRole('alert')).toHaveTextContent('We could not confirm. Check the list before trying again.')
    expect(screen.queryByText(/Sent for approval/)).toBeNull()
    expect(m.safeRefresh).toHaveBeenCalledTimes(1)
    view.again({ open: openOf([{ ...before, days: [...before.days, open7('o1b', { day_number: 9, work_date: '2026-10-09' })] }]) })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Confirm today', { exact: false })).toBeInTheDocument()
    expect(tickOf('Alpha, Test')).not.toBeChecked()
  })

  it('does not send a tick that fresh data took away', () => {
    const view = renderQueue({ open: openOf([guard(1, 'Alpha', [open7('a')]), guard(2, 'Bravo', [open7('b')])]) })
    fireEvent.click(tickOf('Alpha, Test'))
    fireEvent.click(tickOf('Bravo, Test'))
    view.again({ open: openOf([guard(1, 'Alpha', [open7('a', { version: 5 })]), guard(2, 'Bravo', [open7('b')])]) })
    expect(tickOf('Alpha, Test')).not.toBeChecked()
    click('Give a reason for 1 guard')
    expect(screen.getByRole('dialog')).toHaveTextContent('Bravo, Test')
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Alpha, Test')
  })

  // The list unmounts on the Filed tab: ticks and the notice held there would come back as if nothing had happened.
  it('keeps a hand untick and the "Not sent" notice through a look at the Filed tab', async () => {
    answer({ outcome: 'refused', error: 'Changed since you opened it, or already sent. Check it in the list.' })
    renderQueue({ open: openOf([stillOn(1, 'Alpha'), stillOn(2, 'Bravo')]) })
    fireEvent.click(tickOf('Bravo, Test'))
    click('Same reason for 1 guard')
    await screen.findByText(/^Not sent: Alpha, Test/)
    toFiled()
    toTodo()
    expect(screen.getByText(/^Not sent: Alpha, Test/)).toBeInTheDocument()
    expect(tickOf('Bravo, Test')).not.toBeChecked()
    expect(tickOf('Alpha, Test')).toBeChecked()
  })

  // The linked case shows the whole streak: a day outside the chosen SA or store would be filed in another SA's name without anyone choosing it.
  it('starts a linked case\'s days outside the chosen SA or store unticked, and still files them when ticked by hand', async () => {
    const own = open7('a', { work_date: '2026-10-07' })
    const other = open7('b', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })
    const dayBoxes = (dlg: HTMLElement) => within(within(dlg).getByRole('group', { name: 'Which days?' })).getAllByRole('checkbox')
    renderQueue({ rights: ADMIN, ownList: false, caseRequested: true, linkedGroup: group([own, other]), saSites: ['det1'], filters: { ...FILTERS, sa: 'sa1' } })
    click('Give a reason')
    let dlg = await form()
    // Days at two sites: each box says which, or one cannot tell what the unticked day is.
    expect(dayBoxes(dlg)).toHaveLength(2)
    expect(dayBoxes(dlg)[0]).toHaveAccessibleName(/Day 7.*, Store One$/)
    expect(dayBoxes(dlg)[1]).toHaveAccessibleName(/Day 8.*, Store Two$/)
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'client_request', text: '', asked: null }]))
    cleanup()
    // Its only day is outside the store: it must still be possible to tick it.
    m.submitSevenDayCases.mockClear()
    renderQueue({ rights: ADMIN, ownList: false, caseRequested: true, linkedGroup: group([other]), filters: { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' } })
    click('Give a reason')
    dlg = await form()
    pick(dlg, 'Client request')
    expect(within(dlg).getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.click(dayBoxes(dlg)[0])
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['b'], versions: [3], preset: 'client_request', text: '', asked: null }]))
  })

  // Another site's words, filled in by the form, would be filed for the ticked day by one press of Send.
  it('fills a linked case\'s form only from the days that start ticked, and shows a return note only while its day is ticked', async () => {
    const newer = { ...SUB, id: 's2', reason_preset: 'client_request' as never, reason_text: 'Store Two asked for cover.', created_at: '2026-10-08T05:00:00Z' }
    const own = day('a', 'returned', { current_submission: SUB, current_decision: DEC })
    const other = day('b', 'returned', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two', current_submission: newer, current_decision: { ...DEC, id: 'd2', note: 'Say who asked' } })
    const notes = (dlg: HTMLElement) => within(dlg).queryAllByTestId('return-note').map((n) => n.textContent)
    const tickSecond = (dlg: HTMLElement) => fireEvent.click(within(within(dlg).getByRole('group', { name: 'Which days?' })).getAllByRole('checkbox').at(-1)!)
    const linked = { rights: ADMIN, ownList: false, caseRequested: true, filters: { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' } }
    renderQueue({ ...linked, linkedGroup: group([own, other]) })
    click('Fix the reason')
    let dlg = await form()
    expect(within(dlg).getByRole('textbox')).toHaveValue('Reliever did not report for duty.')
    expect(notes(dlg)).toEqual(['Returned: Name the reliever please'])
    tickSecond(dlg)
    expect(notes(dlg)).toEqual(['Returned: Name the reliever please', 'Returned: Say who asked'])
    cleanup()
    // No day starts ticked: nothing is filled in, not even the chosen store's last reason, until the person chooses.
    renderQueue({ ...linked, linkedGroup: group([day('c', 'approved', { current_submission: SUB }), other]) })
    click('Fix the reason')
    dlg = await form()
    expect(within(dlg).getByRole('textbox')).toHaveValue('')
    for (const radio of within(dlg).getAllByRole('radio')) expect(radio).not.toBeChecked()
    expect(notes(dlg)).toEqual([])
    tickSecond(dlg)
    expect(notes(dlg)).toEqual(['Returned: Say who asked'])
  })

  it('takes a linked case\'s last reason from the chosen SA\'s sites only, and from any site with no filter', async () => {
    const newer = { ...SUB, id: 's2', reason_text: 'Store Two had no reliever.', created_at: '2026-10-08T05:00:00Z' }
    const linkedGroup = group([
      day('a', 'approved', { current_submission: SUB }),
      day('b', 'approved', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two', current_submission: newer }),
      open7('c', { day_number: 9 }),
    ])
    const linked = { rights: ADMIN, ownList: false, caseRequested: true, linkedGroup }
    renderQueue({ ...linked, saSites: ['det1'], filters: { ...FILTERS, sa: 'sa1' } })
    click('Give a reason')
    expect(within(await form()).getByRole('textbox')).toHaveValue('Reliever did not report for duty.')
    cleanup()
    renderQueue(linked)
    click('Give a reason')
    expect(within(await form()).getByRole('textbox')).toHaveValue('Store Two had no reliever.')
  })

  // The to-do row lists the chosen store's days only: another store's returned reason in its form would be filed for them, with no note shown.
  it('starts a to-do case\'s form blank when only another store has a reason, and keeps its hand tick after a refused send', async () => {
    const newer = { ...SUB, id: 's2', reason_preset: 'client_request' as never, reason_text: 'Store Two asked for cover.' }
    const other = day('b', 'returned', { detachment_id: 'det2', detachment_name: 'Store Two', current_submission: newer, current_decision: DEC })
    answer({ outcome: 'refused', error: "You can't file a reason for this case." })
    renderQueue({ rights: ADMIN, ownList: false, open: openOf([group([other, open7('a', { day_number: 8 })])]), filters: { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' } })
    const blank = (dlg: HTMLElement) => {
      expect(within(dlg).getByRole('textbox')).toHaveValue('')
      for (const radio of within(dlg).getAllByRole('radio')) expect(radio).not.toBeChecked()
    }
    click('Give a reason')
    let dlg = await form()
    blank(dlg)
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(tickOf('Dela Cruz, Juan'))
    click('Give a reason for 1 guard')
    dlg = await form()
    blank(dlg)
    pick(dlg, 'Client request')
    send(dlg)
    expect(await within(dlg).findByRole('alert')).toHaveTextContent("You can't file a reason for this case.")
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }))
    expect(tickOf('Dela Cruz, Juan')).toBeChecked()
  })

  // The open days did not change, but what one tap would now send did: the old tick would file a reason the admin never picked.
  it('drops a hand tick when the case moves to another block or gets another last reason', () => {
    const earlier = (over: Partial<SevenDayDay>) => guard(1, 'Alpha', [day('f1', 'approved', { current_submission: SUB, ...over }), open7('o1', { day_number: 8 })])
    const view = renderQueue({ rights: ADMIN, ownList: false, open: openOf([earlier({ status: 'rejected', current_decision: { ...DEC, outcome: 'rejected' } })]) })
    fireEvent.click(tickOf('Alpha, Test'))
    view.again({ open: openOf([earlier({ status: 'for_approval', version: 4 })]) })
    expect(screen.getByText('Confirm today', { exact: false })).toBeInTheDocument()
    expect(tickOf('Alpha, Test')).not.toBeChecked()
    fireEvent.click(tickOf('Alpha, Test'))
    expect(tickOf('Alpha, Test')).toBeChecked()
    view.again({ open: openOf([earlier({ version: 6, current_submission: { ...SUB, id: 's2', reason_text: 'Another reason.' } })]) })
    expect(tickOf('Alpha, Test')).not.toBeChecked()
  })

  // Nothing was filed: a form that closes throws the typed explanation away.
  it.each([
    ['could not be confirmed', { outcome: 'unknown' }, 'We could not confirm. Check the list before trying again.'],
    ['was refused', { outcome: 'refused', error: "You can't file a reason for this case." }, "You can't file a reason for this case."],
  ])('keeps the form and the typed words when the only case %s', async (_what, result, shown) => {
    answer(result)
    renderQueue({ open: openOf([group([open7('a')])]) })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Emergency')
    typed(dlg, 'Typhoon closed the road to the relief post.')
    send(dlg)
    expect(await within(dlg).findByRole('alert')).toHaveTextContent(shown)
    expect(within(dlg).getByRole('textbox')).toHaveValue('Typhoon closed the road to the relief post.')
    expect(within(dlg).getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(screen.queryByText(/Sent for approval/)).toBeNull()
  })

  // A stale case cannot be sent again as it was: the form closes and the page says why.
  it('closes the form when the case changed since it was opened', async () => {
    answer({ outcome: 'refused', error: 'Changed since you opened it, or already sent. Check it in the list.' })
    renderQueue({ open: openOf([group([open7('a')])]) })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText(/^Not sent: Dela Cruz, Juan: Changed since/)).toBeInTheDocument()
  })

  // A second tap while the first send is out would report the just-filed days as changed, or file under another reason.
  it('takes no tick, form or second send while one is under way', async () => {
    let finish!: (v: unknown) => void
    m.submitSevenDayCases.mockReturnValue(new Promise((r) => { finish = r }))
    renderQueue({ open: openOf([stillOn(1, 'Alpha'), guard(2, 'Bravo', [open7('b')])]) })
    const go = button('Same reason for 1 guard')
    fireEvent.click(go)
    fireEvent.click(go)
    expect(m.submitSevenDayCases).toHaveBeenCalledTimes(1)
    expect(button('Sending…')).toBeDisabled()
    expect(tickOf('Alpha, Test')).toBeDisabled()
    expect(tickOf('Bravo, Test')).toBeDisabled()
    for (const name of ['Change', 'Give a reason', 'Tick all', 'Tick a guard first']) expect(button(name)).toBeDisabled()
    fireEvent.click(screen.getByText('Bravo, Test'))
    expect(tickOf('Bravo, Test')).not.toBeChecked()
    finish({ ok: true, data: [filedRow('o1')] })
    await waitFor(() => expect(button('Tick all')).toBeEnabled())
  })

  // An answer that comes late must not hide what a manager did in between.
  it('does not paint an answer at version 2 over fresh data at version 3 that says returned', async () => {
    let finish!: (v: unknown) => void
    m.submitSevenDayCases.mockReturnValue(new Promise((r) => { finish = r }))
    const view = renderQueue({ open: openOf([group([open7('a', { version: 1 })])]) })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    view.again({ open: openOf([group([open7('a', { version: 3, status: 'returned', current_submission: SUB, current_decision: DEC })])]) })
    finish({ ok: true, data: [filedRow('a', 2)] })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('Returned to you', { exact: false })).toBeInTheDocument()
    expect(button('Fix the reason')).toBeEnabled()
  })
})

describe.each(['phone', 'laptop'] as const)('tapping a to-do row (%s layout)', (initialLayout) => {
  // A thumb on the menu, or on a link, must not add or drop a guard from the send.
  it('ticks a "Needs a reason" row from its words, not from its menu or link', () => {
    renderQueue({ initialLayout, rights: ADMIN, ownList: false, open: openOf([group([open7('a')])]) })
    const words = screen.getByText('Dela Cruz, Juan')
    fireEvent.click(words)
    expect(tickOf('Dela Cruz, Juan')).toBeChecked()
    fireEvent.click(words)
    expect(tickOf('Dela Cruz, Juan')).not.toBeChecked()
    for (const control of [button(/^Action ··· for Dela/), button('Copy'), screen.getByRole('link', { name: "Guard's record" })]) fireEvent.click(control)
    expect(tickOf('Dela Cruz, Juan')).not.toBeChecked()
    fireEvent.click(tickOf('Dela Cruz, Juan'))
    expect(tickOf('Dela Cruz, Juan')).toBeChecked()
  })

  // "Confirm today" sends with one button and no form: a stray tap there would add or drop a guard unseen.
  it('leaves a "Confirm today" row\'s tick to its box', () => {
    renderQueue({ initialLayout, open: openOf([stillOn(1, 'Alpha')]) })
    fireEvent.click(screen.getByText('Alpha, Test'))
    expect(tickOf('Alpha, Test')).toBeChecked()
    expect(button('Same reason for 1 guard')).toBeEnabled()
  })
})

describe('more cases than one send takes', () => {
  const many = (make: (n: number, last: string) => SevenDayGroup) => Array.from({ length: 51 }, (_, i) => make(100 + i, `N${String(i).padStart(2, '0')}`))

  // "Tick all" that silently stops at 50 reads as everything ticked.
  it('says the tick button takes the first 50, and what to do with the rest', () => {
    renderQueue({ rights: ADMIN, ownList: false, open: openOf(many((n, last) => guard(n, last, [open7(`d${n}`)]))) })
    expect(screen.queryByText(/One send takes up to 50 cases/)).toBeNull()
    click('Tick the first 50')
    expect(button('Give a reason for 50 guards')).toBeEnabled()
    expect(screen.getByText('One send takes up to 50 cases. Send the ticked ones, then tick the rest.')).toBeInTheDocument()
    // Case 51 ticked by hand: the send is off, so "send the ticked ones" would be a dead end.
    fireEvent.click(tickOf('N50, Test'))
    expect(screen.queryByText(/Send the ticked ones/)).toBeNull()
    expect(button('Up to 50 at a time: untick 1')).toBeDisabled()
  })

  it('says only the first 50 of "Confirm today" start ticked, while that is so', () => {
    renderQueue({ open: openOf(many(stillOn)) })
    const note = () => screen.queryByText('Up to 50 at a time: the first 50 are ticked.')
    expect(note()).toBeInTheDocument()
    fireEvent.click(tickOf('N00, Test'))
    expect(note()).toBeNull()
  })
})

describe('the page menu below md', () => {
  // The menu must not offer a page the matrix refuses.
  it('offers "All waiting for approval" to approvers only', () => {
    renderQueue({ rights: ADMIN })
    expect(screen.getByRole('link', { name: 'All waiting for approval' })).toBeInTheDocument()
    cleanup()
    renderQueue()
    expect(screen.queryByRole('link', { name: 'All waiting for approval' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Monthly summary' })).toBeInTheDocument()
  })
})

describe('what the page shows around the list', () => {
  it('shows a linked case outside the filter with the "Shown from a link" banner', () => {
    renderQueue({ caseRequested: true, linkedGroup: group([day('z', 'approved', { current_submission: SUB })], { guard_id: 'g9', guard_full_name: 'Santos, Maria', guard_last_name: 'Santos', guard_first_name: 'Maria' }) })
    expect(screen.getByText('Shown from a link')).toBeInTheDocument()
    expect(screen.getAllByText('Santos, Maria').length).toBeGreaterThan(0)
  })

  it('gives a reason for an open linked day at the viewer\'s own site only, and keeps the decide buttons of a filed one', async () => {
    const linkedGroup = group([open7('a', { work_date: '2026-10-07' }), open7('b', { day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
    renderQueue({ caseRequested: true, linkedGroup, fileSites: ['det1'] })
    click('Give a reason')
    const dlg = await form()
    pick(dlg, 'Client request')
    send(dlg)
    await waitFor(() => expect(sent()).toEqual([{ ids: ['a'], versions: [3], preset: 'client_request', text: '', asked: null }]))
    cleanup()
    renderQueue({ caseRequested: true, linkedGroup, fileSites: [] })
    expect(names()).not.toContain('Give a reason')
    cleanup()
    renderQueue({ rights: ADMIN, caseRequested: true, linkedGroup: group([day('z', 'for_approval', { current_submission: SUB })]) })
    expect(names()).toContain('Approve')
  })

  it('says so when a linked case is not readable', () => {
    renderQueue({ caseRequested: true, linkedGroup: null })
    expect(screen.getByText(/not available to you/)).toBeInTheDocument()
  })

  it('shows superseded links and the reasons recorded before the new flow in the history drawer', async () => {
    const superseded = { id: 'l1', submission_id: 's1', decision_id: null, work_date: '2026-10-07', detachment_id_snapshot: 'det0', detachment_name_snapshot: 'Old Store', client_kind_snapshot: 'mcdonalds' as const, day_number_snapshot: 7, streak_start_snapshot: '2026-10-01', shift_snapshot: 'DS', linked_at: '2026-10-08T01:00:00Z', superseded_at: '2026-10-08T03:00:00Z', superseded_reason: 'site_changed' as const, live: false, submission: SUB, decision: null }
    renderQueue({
      open: openOf([group([day('a', 'pending_sa', { links: [superseded] })])]),
      legacy: { 'seven_day:g1:2026-10-07': [{ id: 'x', actionType: 'reason', reason: 'Old menu reason text', submittedByName: 'Lim, Rosa', submittedAt: '2026-09-20T01:00:00Z' }] },
    })
    click('History')
    expect(await screen.findByText('Superseded')).toBeInTheDocument()
    expect(screen.getByText('The day moved to another site')).toBeInTheDocument()
    expect(screen.getByText('Old Store')).toBeInTheDocument()
    expect(screen.getByText('Old menu reason text')).toBeInTheDocument()
  })

  it('shows the load-error text, never an empty queue', () => {
    renderQueue({ open: null, openError: "Couldn't load the to-do list.", page: null, loadError: "Couldn't load the 7th-day duty list — reload and try again.", warningsLoadFailed: true })
    expect(screen.getByText("Couldn't load the to-do list.", { selector: 'p[role="status"]' })).toBeInTheDocument()
    expect(screen.queryByText('All done for today.')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the to-do list")
    expect(button('To do')).toBeInTheDocument()
    expect(button(/^Coming up/)).not.toHaveTextContent('0')
    comingUp()
    expect(screen.getByText("Couldn't load — this is not a zero.")).toBeInTheDocument()
    expect(screen.getByText('The advance requests could not be loaded.')).toBeInTheDocument()
    toFiled()
    expect(screen.getByText(/Couldn.t load the 7th-day duty list/, { selector: 'p[role="status"]' })).toBeInTheDocument()
    expect(screen.queryByText('Nothing here.')).toBeNull()
  })

  // A cut read with none of the viewer's cases in it looks exactly like a finished list.
  it('never calls a cut list done or zero', () => {
    renderQueue({ fileSites: ['det9'], open: openOf([group([open7('a')])], [], true) })
    expect(screen.getByText('Not all cases could be loaded. Pick a store or an SA to see the rest.')).toBeInTheDocument()
    expect(screen.queryByText('All done for today.')).toBeNull()
    expect(button('To do')).toBeInTheDocument()
  })

  it('says all done only for a complete, empty list', () => {
    renderQueue()
    expect(screen.getByText('All done for today.')).toBeInTheDocument()
    expect(button('To do 0')).toBeInTheDocument()
  })
})

describe('the day 5-6 panel and advance requests follow the matrix', () => {
  const warn = { guardId: 'g3', guardName: 'Reyes, Carlo', guardCode: 'G-0003', detachmentId: 'det1', detachmentName: 'Store One', saName: null, currentStreak: 6, latestWorkDate: '2026-10-08', shift: 'DS' }
  const request = (status: SevenDayAdvance['status'], login = 'user-sa'): SevenDayAdvance => ({
    id: 'r1', guard_id: 'g4', guard_full_name: 'Ramos, Dina', guard_code: 'G-0004', expected_date: '2026-10-10', expected_streak_start: '2026-10-04', detachment_id: 'det1', client_kind: 'mcdonalds',
    status, version: 2, created_at: '2026-10-08T01:00:00Z', current_submission: { ...SUB, submitted_by_login: login }, current_decision: status === 'returned' ? DEC : null,
  })

  it('lets an SA request ahead and resubmit a returned request, but not decide', () => {
    renderQueue({ dutyWarnings: [warn], open: openOf([group([open7('a')])], [request('returned')]) })
    comingUp()
    expect(names()).toEqual(expect.arrayContaining(['Request ahead', 'Resubmit']))
    expect(names()).not.toContain('Approve')
  })

  // A returned request is work left: the folded block must not sit under "All done".
  it('shows a returned request on the folded header, and no Request ahead or Resubmit at a site the viewer only reads', () => {
    renderQueue({ dutyWarnings: [{ ...warn, detachmentId: 'det2' }], fileSites: ['det9'], open: openOf([group([open7('a')])], [request('returned')]) })
    expect(button(/^Coming up/)).toHaveAttribute('aria-expanded', 'false')
    expect(button(/^Coming up/)).toHaveTextContent('Returned 1')
    comingUp()
    expect(screen.getByText('Ramos, Dina')).toBeInTheDocument()
    expect(names()).not.toContain('Resubmit')
    expect(names()).not.toContain('Request ahead')
    cleanup()
    renderQueue({ open: openOf([], [request('returned')]) })
    expect(screen.queryByText('All done for today.')).toBeNull()
    expect(button(/^Coming up/)).toHaveAttribute('aria-expanded', 'true')
  })

  // Notices link to #coming-up; on the Filed tab or folded, the link would land on nothing.
  it('opens the block for #coming-up, also from an address that would start on Filed', () => {
    m.search = 'status=approved'
    window.history.replaceState(null, '', '/x?status=approved#coming-up')
    renderQueue({ dutyWarnings: [warn] })
    expect(button(/^To do/)).toHaveAttribute('aria-pressed', 'true')
    expect(button(/^Coming up/)).toHaveAttribute('aria-expanded', 'true')
  })

  it('starts on Filed for an address with a filed status', () => {
    m.search = 'status=approved'
    renderQueue()
    expect(button(/^Filed/)).toHaveAttribute('aria-pressed', 'true')
  })

  it('lets an approver decide a for-approval request, but never their own', () => {
    renderQueue({ rights: ADMIN, dutyWarnings: [warn], open: openOf([], [request('for_approval')]) })
    comingUp()
    expect(names()).toEqual(expect.arrayContaining(['Approve', 'Return', 'Reject']))
    cleanup()
    renderQueue({ rights: ADMIN, open: openOf([], [request('for_approval', ME)]) })
    comingUp()
    expect(names()).not.toContain('Approve')
  })

  it('shows no Approve on an advance request the database calls the viewer\'s own, filed from another login', () => {
    const r = request('for_approval')
    renderQueue({ rights: ADMIN, open: openOf([], [{ ...r, current_submission: { ...SUB, viewer_is_submitter: true } }]) })
    comingUp()
    expect(names()).not.toContain('Approve')
    expect(names()).not.toContain('Reject')
  })

  it('opens the form in advance mode from Request ahead', async () => {
    renderQueue({ dutyWarnings: [warn] })
    comingUp()
    click('Request ahead')
    expect(await screen.findByText('Request approval ahead')).toBeInTheDocument()
  })

  it('says so when more advance requests exist than the 200 listed, with no chips', () => {
    renderQueue({ open: { ...openOf([group([open7('a')])], [request('returned')]), advanceTotal: 201 } })
    expect(button(/^Coming up/)).not.toHaveTextContent('Returned')
    comingUp()
    expect(screen.getByText(/Showing 1 of 201 advance requests/)).toBeInTheDocument()
  })
})

describe('what an approver sees before deciding, and paging and search after a write', () => {
  const sub2 = { ...SUB, id: 's2', reason_text: 'Second reliever also absent.' }

  it('shows the reason of EVERY justification in the row, not only the first day\'s', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([
      day('a', 'for_approval', { day_number: 7, current_submission: SUB }),
      day('b', 'for_approval', { day_number: 8, work_date: '2026-10-08', current_submission: sub2 }),
    ])]) })
    toFiled()
    expect(screen.getByText(/Reliever did not report for duty\./)).toBeInTheDocument()
    expect(screen.getByText(/Second reliever also absent\./)).toBeInTheDocument()
  })

  // One row per status keeps each row's days and buttons apart; a chosen status must not leave the other's buttons or words behind.
  it('keeps both sets of buttons for a case with waiting and approved days, and narrows to the chosen status', () => {
    const g = group([
      day('a', 'for_approval', { current_submission: SUB }),
      day('b', 'approved', { work_date: '2026-10-08', day_number: 8, current_submission: sub2, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other' } }),
      day('c', 'pending_sa', { work_date: '2026-10-09', day_number: 9 }),
    ])
    const view = renderQueue({ rights: ADMIN, page: pageOf([g]) })
    toFiled()
    expect(names()).toEqual(expect.arrayContaining(['Approve', 'Reopen']))
    expect(button('Filed 1')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Select 2026-10-09' })).toBeNull()
    view.again({ filters: { ...FILTERS, status: 'approved' } })
    expect(names()).not.toContain('Approve')
    expect(names()).toContain('Reopen')
    // The button shown from md; the page menu below md holds the same action.
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy all on this page' }).at(-1)!)
    expect(m.copyBulk).toHaveBeenCalledWith([{ group: g, dayIds: ['b'] }], '2026-10-09')
  })

  it('with a site filter on, pre-ticks only that site\'s days to decide, and labels each day with its site', () => {
    const g = group([day('a', 'for_approval', { current_submission: SUB }), day('b', 'for_approval', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two', current_submission: sub2 })])
    renderQueue({ rights: ADMIN, page: pageOf([g]), filters: { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' } })
    toFiled()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
    expect(screen.getAllByText('Store Two').length).toBeGreaterThan(0)
  })

  it('with an SA filter on, pre-ticks only days at that SA\'s sites, and nothing when the SA\'s sites could not be read', () => {
    const g = group([day('a', 'for_approval', { current_submission: SUB }), day('b', 'for_approval', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two', current_submission: sub2 })])
    const filters = { ...FILTERS, sa: 'sa1' }
    const view = renderQueue({ rights: ADMIN, page: pageOf([g]), saSites: ['det1'], filters })
    toFiled()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
    view.again({ saSites: [] })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
  })

  it('switching from no SA filter to an SA whose sites could not be read clears the old ticks on the same mounted row', () => {
    const g = group([day('a', 'for_approval', { current_submission: SUB }), day('b', 'for_approval', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two', current_submission: sub2 })])
    const view = renderQueue({ rights: ADMIN, page: pageOf([g]) })
    toFiled()
    chooseDays()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).toBeChecked()
    view.again({ saSites: [], filters: { ...FILTERS, sa: 'sa1' } })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
  })

  // A pre-ticked day that turns out to be the viewer's own on the same mounted row stayed ticked and disabled: every decision then failed with P0403.
  it('unticks a day that becomes the viewer\'s own after a refresh, and Approve sends only the other day', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'b', status: 'approved', version: 4 }] })
    const b = day('b', 'for_approval', { day_number: 8, work_date: '2026-10-08', current_submission: sub2 })
    const page = (own: boolean) => pageOf([group([day('a', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: own } }), b])])
    const view = renderQueue({ rights: ADMIN, page: page(false) })
    toFiled()
    chooseDays()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    view.again({ page: page(true) })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).toBeChecked()
    click('Approve')
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['b'], [3], 'approved', null))
  })

  it('keeps Previous when the last page emptied after a decision (offset past the total)', () => {
    m.search = 'status=for_approval&offset=25'
    renderQueue({ page: { ...pageOf([]), total_groups: 25 }, filters: { ...FILTERS, status: 'for_approval', offset: 25 } })
    expect(button('Previous')).toBeEnabled()
  })

  it('empties the search box when Clear filters is pressed', () => {
    renderQueue({ filters: { ...FILTERS, q: 'Dela Cruz' } })
    expect(screen.getByRole('searchbox', { name: 'Search guard' })).toHaveValue('Dela Cruz')
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(screen.getByRole('searchbox', { name: 'Search guard' })).toHaveValue('')
  })

  // Show void counts in "Filters (N)": Clear must be offered for it alone and must switch it off with the rest.
  it('clears Show void together with a search on Filed, and offers Clear for Show void alone', () => {
    const cleared = () => {
      const url = new URLSearchParams('tab=filed&void=1&q=Cruz')
      m.writeParams.mock.calls.at(-1)![0](url)
      return url.toString()
    }
    const view = renderQueue({ filters: { ...FILTERS, showVoid: true, q: 'Cruz' } })
    toFiled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(cleared()).toBe('tab=filed')
    m.writeParams.mockClear()
    view.again({ filters: { ...FILTERS, showVoid: true } })
    click('Clear filters')
    expect(cleared()).toBe('tab=filed')
    // Nothing was filtered out: an empty list is not "no match".
    expect(screen.queryByText('Nothing matches these filters.')).toBeNull()
  })

  it('shows a failed linked read as a load failure, not as a missing case', () => {
    renderQueue({ caseRequested: true, linkedGroup: null, linkedLoadFailed: true })
    expect(screen.queryByText(/not available to you/)).toBeNull()
    expect(screen.getByText(/Couldn.t load this case/)).toBeInTheDocument()
  })

  it('warns in the history drawer when the old reasons could not be loaded', async () => {
    renderQueue({ legacyLoadFailed: true, open: openOf([group([day('a', 'pending_sa')])]) })
    click('History')
    expect(await screen.findByText(/earlier reasons could not be loaded/i)).toBeInTheDocument()
    expect(screen.queryByText('Nothing recorded yet.')).toBeNull()
  })

  it('still warns about the old reasons when the day already has a newer justification', async () => {
    const link = { id: 'l1', submission_id: 's1', decision_id: null, work_date: '2026-10-07', detachment_id_snapshot: 'det1', detachment_name_snapshot: 'Store One', client_kind_snapshot: 'mcdonalds' as const, day_number_snapshot: 7, streak_start_snapshot: '2026-10-01', shift_snapshot: 'DS', linked_at: '2026-10-08T01:00:00Z', superseded_at: null, superseded_reason: null, live: true, submission: SUB, decision: null }
    renderQueue({ legacyLoadFailed: true, open: openOf([group([day('a', 'pending_sa', { links: [link] })])]) })
    click('History')
    expect(await screen.findByText(/earlier reasons could not be loaded/i)).toBeInTheDocument()
  })
})

describe.each(['phone', 'laptop'] as const)('Filed in the %s layout', (initialLayout) => {
  const filedSub = { current_submission: SUB }
  const waiting = () => group([day('a', 'for_approval', filedSub), day('b', 'for_approval', { ...filedSub, work_date: '2026-10-08', day_number: 8, version: 5 })])
  const approvedByOther = { ...DEC, outcome: 'approved' as const, note: null, decided_by_login: 'other' }
  const filedQueue = (over: Partial<SevenDayQueueProps>) => {
    const view = renderQueue({ rights: ADMIN, initialLayout, ...over })
    toFiled()
    return view
  }
  const NOTE = 'Name the reliever please'
  // Approve and Reject confirm in an alert dialog; Return and Reopen in a form of their own.
  const confirmed = async (name: 'Approve' | 'Return' | 'Reject' | 'Reopen') => {
    const write = (dlg: HTMLElement) => fireEvent.change(within(dlg).getByRole('textbox'), { target: { value: NOTE } })
    if (name === 'Approve') return fireEvent.click(await dialogBtn(name))
    if (name === 'Reject') {
      write(await dialog())
      return fireEvent.click(await dialogBtn(name))
    }
    const dlg = await form()
    write(dlg)
    fireEvent.click(within(dlg).getByRole('button', { name }))
  }

  it.each([['Approve', 'approved'], ['Return', 'returned'], ['Reject', 'rejected'], ['Reopen', 'reopen']] as const)('sends %s the row\'s day ids and versions', async (name, outcome) => {
    const g = outcome === 'reopen'
      ? group([day('a', 'approved', { ...filedSub, current_decision: approvedByOther }), day('b', 'approved', { ...filedSub, work_date: '2026-10-08', day_number: 8, version: 5, current_decision: approvedByOther })])
      : waiting()
    filedQueue({ page: pageOf([g]) })
    click(name)
    await confirmed(name)
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['a', 'b'], [3, 5], outcome, outcome === 'approved' ? null : NOTE))
  })

  it('copies the row\'s days and opens its history', async () => {
    const g = waiting()
    filedQueue({ page: pageOf([g]) })
    click('Copy')
    await waitFor(() => expect(m.copySevenDay).toHaveBeenCalledWith(g, ['a', 'b']))
    click('History')
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  const twoSites = () => group([day('a', 'for_approval', filedSub), day('b', 'for_approval', { ...filedSub, work_date: '2026-10-08', day_number: 8, version: 5, detachment_id: 'det2', detachment_name: 'Store Two' })])
  const storeOne = { ...FILTERS, detachment: 'det1', detachmentName: 'Store One' }
  const other = () => (initialLayout === 'phone' ? 'Laptop layout' : 'Phone layout')
  const approve = async () => {
    click('Approve')
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledTimes(1))
    return m.decideSevenDay.mock.calls[0].slice(0, 2)
  }
  const box = (date: string) => screen.getByRole('checkbox', { name: `Select ${date}` })
  const closeDays = () => fireEvent.click(screen.getAllByRole('button', { name: 'Close day choice' })[0])

  // Opening, closing or switching the layout must never add or drop a day.
  it.each(['as drawn', 'closed', 'opened again', 'switched'])('sends only the day inside the store filter (%s)', async (how) => {
    filedQueue({ page: pageOf([twoSites()]), filters: storeOne })
    expect(screen.getByText('1 of 2 days ticked')).toBeInTheDocument()
    if (how === 'closed' || how === 'opened again') closeDays()
    if (how === 'opened again') chooseDays()
    if (how === 'switched') click(other())
    expect(await approve()).toEqual([['a'], [3]])
  })

  it('keeps a hand untick and an added day through a change of layout', async () => {
    filedQueue({ page: pageOf([twoSites()]), filters: storeOne })
    fireEvent.click(box('2026-10-07'))
    fireEvent.click(box('2026-10-08'))
    click(other())
    expect(box('2026-10-07')).not.toBeChecked()
    expect(box('2026-10-08')).toBeChecked()
    expect(await approve()).toEqual([['b'], [5]])
  })

  // The ticks are the queue's now: one that outlived its row would send a day chosen under another filter or page.
  it.each([
    ['another store and back', (view: ReturnType<typeof renderQueue>) => { view.again({ filters: { ...storeOne, detachment: 'det2' } }); view.again({ filters: storeOne }) }],
    ['another page and back', (view: ReturnType<typeof renderQueue>) => { view.again({ page: pageOf([]) }); view.again({ page: pageOf([twoSites()]) }) }],
    ['To do and back', () => { toTodo(); toFiled() }],
  ])('starts from the default ticks after %s', (_what, away) => {
    const view = filedQueue({ page: pageOf([twoSites()]), filters: storeOne })
    fireEvent.click(box('2026-10-07'))
    expect(box('2026-10-07')).not.toBeChecked()
    away(view)
    expect(box('2026-10-07')).toBeChecked()
    expect(box('2026-10-08')).not.toBeChecked()
  })

  it('keeps the ticks of a linked case and of its row in the list apart', async () => {
    const g = twoSites()
    filedQueue({ page: pageOf([g]), caseRequested: true, linkedGroup: g, filters: storeOne })
    // The linked copy stands first; a day ticked there must not join the list row's send.
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select 2026-10-08' })[0])
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' }).at(-1)!)
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['a'], [3], 'approved', null))
  })

  // The one day is outside the store filter: it can be chosen, sent, and unchosen again after closing.
  it('lets a lone day outside the filter be ticked and sent, or unticked again after closing', async () => {
    const lone = () => pageOf([group([day('b', 'for_approval', { ...filedSub, version: 5, detachment_id: 'det2', detachment_name: 'Store Two' })])])
    filedQueue({ page: lone(), filters: storeOne })
    expect(button('Approve')).toBeDisabled()
    closeDays()
    chooseDays()
    fireEvent.click(box('2026-10-07'))
    closeDays()
    chooseDays()
    fireEvent.click(box('2026-10-07'))
    expect(button('Approve')).toBeDisabled()
    fireEvent.click(box('2026-10-07'))
    expect(await approve()).toEqual([['b'], [5]])
  })

  it('starts with nothing ticked when the chosen SA\'s sites could not be read', () => {
    filedQueue({ page: pageOf([waiting()]), saSites: [], filters: { ...FILTERS, sa: 'sa1' } })
    expect(box('2026-10-07')).not.toBeChecked()
    expect(box('2026-10-08')).not.toBeChecked()
    expect(button('Approve')).toBeDisabled()
  })

  it('shows an SA the days but no decide action', () => {
    filedQueue({ rights: SA, page: pageOf([waiting()]) })
    click('Show days')
    expect(screen.getByRole('list', { name: 'Days' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull()
    for (const w of ['Approve', 'Return', 'Reject', 'Reopen', 'Choose days']) expect(names()).not.toContain(w)
  })

  // The closed row shows every day and reason: without a line saying one is left out, the button reads as covering them all.
  it('sends only the other day when one is the viewer\'s own, and says so, for a decision and for a reopen', async () => {
    const leftOut = 'The reason for 1 of these days is your own, so those are left out.'
    filedQueue({ page: pageOf([group([day('a', 'for_approval', { current_submission: { ...SUB, submitted_by_login: ME } }), day('b', 'for_approval', { ...filedSub, version: 5 })])]) })
    expect(screen.getByText(leftOut)).toBeInTheDocument()
    expect(await approve()).toEqual([['b'], [5]])
    cleanup()
    m.decideSevenDay.mockClear()
    // Day a was filed by the viewer and approved by someone else: still not theirs to reopen.
    filedQueue({ page: pageOf([group([
      day('a', 'approved', { current_submission: { ...SUB, submitted_by_login: ME }, current_decision: approvedByOther }),
      day('b', 'approved', { ...filedSub, version: 5, current_decision: approvedByOther }),
    ])]) })
    expect(screen.getByText(leftOut)).toBeInTheDocument()
    click('Reopen')
    await confirmed('Reopen')
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['b'], [5], 'reopen', NOTE))
  })

  // Someone else's reason that the viewer approved is not "your own reason": the line must name what really left the day out.
  const approvedByMe = { ...approvedByOther, decided_by_login: ME }
  const decidedDay = (id: string, over: Partial<SevenDayDay> = {}) => day(id, 'approved', { ...filedSub, current_decision: approvedByOther, ...over })
  it.each([
    ['their own decision', [decidedDay('a', { current_decision: approvedByMe }), decidedDay('b')], 'You decided 1 of these days yourself, so those are left out.'],
    ['their own reason and decision', [decidedDay('a', { current_decision: approvedByMe }), decidedDay('b'), decidedDay('c', { current_submission: { ...SUB, submitted_by_login: ME } })],
      'For 2 of these days the reason or the decision is your own, so those are left out.'],
    ['nothing but their own decisions', [decidedDay('a', { current_decision: approvedByMe })], 'You made this decision: another approver must reopen it.'],
  ])('says why days are left out of a reopen: %s', (_what, days, line) => {
    filedQueue({ page: pageOf([group(days)]) })
    expect(screen.getByText(line)).toBeInTheDocument()
  })

  it('offers Copy and History only on a void linked case', () => {
    renderQueue({ rights: ADMIN, initialLayout, caseRequested: true, linkedGroup: group([day('v', 'void', filedSub)]) })
    const banner = screen.getByText('Shown from a link').parentElement!
    expect(within(banner).getAllByRole('button').map((b) => b.textContent)).toEqual(['Action ···', 'Copy', 'History'])
  })
})

describe('Copy right after a write', () => {
  // Painting only {status, version} left the old day's null decision behind, so Copy right after Approve said "Approved by an approver " with no name or date.
  it('copies the approver and date of a decision made a moment ago, from the day the action returned', async () => {
    const decidedAt = '2026-10-09T03:30:00Z'
    const before = day('b', 'for_approval', { current_submission: SUB })
    const fresh = day('b', 'approved', { version: 4, current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', note: null, decided_by_name: 'Approver Uno', created_at: decidedAt } })
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'b', status: 'approved', version: 4, day: fresh }] })
    let copied = ''
    m.copySevenDay.mockImplementation(async (g: SevenDayGroup, ids: string[]) => { copied = formatSevenDayCopy(g, ids, '') })
    renderQueue({ rights: ADMIN, page: pageOf([group([before])]) })
    toFiled()
    click('Approve')
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(m.copySevenDay).toHaveBeenCalled())
    expect(copied).toContain(`Status: Approved by Approver Uno ${formatPhtDateTime(decidedAt, 'medium')}`)
  })
})

describe('the approvals list (both clients)', () => {
  const rowOf = (g: SevenDayGroup) => ({ key: `${g.client_kind}:${g.guard_id}:${g.streak_start}`, group: g, waitingSince: SUB.created_at })
  const listOf = (groups: SevenDayGroup[]) => ({ rows: groups.map(rowOf), totalGroups: groups.length, truncated: false, advance: [], advanceForApproval: 0 })
  const renderList = (list: ReturnType<typeof listOf> | null) =>
    render(<SevenDayApprovals viewerId={ME} rights={ADMIN} list={list} loadError={list ? null : "Couldn't load."} legacy={{}} legacyLoadFailed={false}
      overview={[]} sasBySite={[]} month="2026-10" months={['2026-10']} today="2026-10-09" initialLayout="laptop" />)
  const mcdo = () => group([day('a', 'for_approval', { current_submission: SUB })])
  const planet = (over: Partial<SevenDayDay> = {}) => group(
    [day('b', 'for_approval', { client_kind: 'planet-sports', current_submission: SUB, ...over })],
    { guard_id: 'g2', guard_first_name: 'Pedro', guard_last_name: 'Santos', guard_full_name: 'Santos, Pedro', guard_code: 'G-0002', client_kind: 'planet-sports' },
  )
  // The rows of the laptop layout.
  const cases = () => [...screen.getByRole('region', { name: 'Duty cases' }).querySelectorAll<HTMLElement>('tbody[data-case]')]

  // With both clients mixed, a row without its client leaves the approver guessing whose store it is.
  it('names the client on each row', () => {
    renderList(listOf([mcdo(), planet()]))
    expect(cases().map((li) => within(li).queryByText("McDonald's") ? 'mcdo' : within(li).queryByText('Planet Sports') ? 'planet' : null)).toEqual(['mcdo', 'planet'])
  })

  // Nobody decides their own submission: a selectable day there would only end in the database refusing.
  it("does not let the viewer select or decide their own submission", () => {
    renderList(listOf([planet({ current_submission: { ...SUB, submitted_by_login: ME } })]))
    expect(within(cases()[0]).getByRole('checkbox')).toBeDisabled()
    expect(names()).not.toContain('Approve')
  })

  // A decided case left on the list invites a second decision on it.
  it('drops a row once it is decided', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'a', status: 'approved', version: 4, day: null }] })
    renderList(listOf([mcdo(), planet()]))
    fireEvent.click(within(cases()[0]).getByRole('button', { name: 'Approve' }))
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(cases()).toHaveLength(1))
    expect(screen.queryByText('Dela Cruz, Juan', { exact: false })).not.toBeInTheDocument()
  })

  it('filters by client and guard, and a search with no match offers to clear', () => {
    renderList(listOf([mcdo(), planet()]))
    fireEvent.change(screen.getByLabelText('Client'), { target: { value: 'planet-sports' } })
    expect(cases()).toHaveLength(1)
    fireEvent.change(screen.getByLabelText('Search guard'), { target: { value: 'G-0001' } })
    expect(screen.getByText('Nothing matches these filters.')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(cases()).toHaveLength(2)
  })

  // The menu number counts waiting days, not cases: a total that also counted a case's decided days would still not explain it.
  it('counts the cases shown and only their days still waiting', () => {
    renderList(listOf([group([day('a', 'for_approval'), day('c', 'for_approval', { work_date: '2026-10-08' }), day('d', 'approved', { work_date: '2026-10-09' })]), planet()]))
    const total = () => screen.getByRole('button', { name: /^Waiting(?!,)/ })
    expect(total()).toHaveTextContent('2 cases, 3 days')
    fireEvent.change(screen.getByLabelText('Client'), { target: { value: 'planet-sports' } })
    expect(total()).toHaveTextContent('1 case, 1 day')
  })

  // "Nothing is waiting" after a failed read would leave cases unseen.
  it('says the read failed, never that nothing is waiting', () => {
    renderList(null)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the 7th-day approvals list")
    expect(screen.queryByText('Nothing is waiting for a decision.')).not.toBeInTheDocument()
  })
})

// jsdom applies no CSS, so these read the state the phone layout hangs on: what is folded, what stays outside the fold, and what gets sent.
describe('on a phone', () => {
  const controlled = (b: HTMLElement) => b.getAttribute('aria-controls')!.split(' ').map((id) => document.getElementById(id)!)

  it('counts the filters that are on for the tab shown, and keeps Clear and Copy outside the fold', () => {
    renderQueue({ filters: { ...FILTERS, sa: 'sa1', q: 'Cruz', overdueOnly: true, status: 'approved', showVoid: true } })
    const toggle = button('Filters (3)')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const fold = controlled(toggle)
    expect(fold.some((el) => el.contains(screen.getByRole('searchbox', { name: 'Search guard' })))).toBe(true)
    expect(fold.some((el) => el.contains(screen.getByRole('checkbox', { name: 'Overdue only' })))).toBe(true)
    for (const name of ['Clear filters', 'Copy all on this page']) expect(fold.some((el) => el.contains(screen.getAllByRole('button', { name })[0]))).toBe(false)
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    toFiled()
    expect(button('Filters (4)')).toHaveAttribute('aria-expanded', 'true')
  })

  const three = () => group([
    day('a', 'for_approval', { current_submission: SUB, overdue: true }),
    day('b', 'for_approval', { work_date: '2026-10-08', day_number: 8, current_submission: SUB }),
    day('c', 'for_approval', { work_date: '2026-10-09', day_number: 9, current_submission: SUB }),
  ])

  it('says what a closed day list holds back, and after opening it approves only the days still ticked', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [] })
    renderQueue({ rights: ADMIN, page: pageOf([three()]) })
    toFiled()
    expect(screen.queryByRole('list', { name: 'Days' })).toBeNull()
    expect(document.body).toHaveTextContent('Days 7 to 9, Oct 7 to 9')
    expect(screen.getByText('Overdue 1')).toBeInTheDocument()
    expect(screen.queryByText(/days? ticked/)).toBeNull()
    chooseDays()
    const hide = screen.getAllByRole('button', { name: 'Close day choice' }).at(-1)!
    expect(hide).toHaveAttribute('aria-controls', screen.getByRole('list', { name: 'Days' }).id)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select 2026-10-08' }))
    fireEvent.click(hide)
    expect(screen.getByText('2 of 3 days ticked')).toBeInTheDocument()
    click('Approve')
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['a', 'c'], [3, 3], 'approved', null))
  })

  it('has nothing to fold in a one-day case', () => {
    renderQueue({ page: pageOf([group([day('a', 'for_approval', { current_submission: SUB })])]) })
    toFiled()
    expect(screen.queryByRole('button', { name: /^(Show|Choose) days$/ })).toBeNull()
  })

  it('brings the text box into view when a reason that needs words is picked, not when the form opens with one', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const last = { ...SUB, reason_preset: 'emergency' as const }
      renderQueue({ open: openOf([group([day('a', 'returned', { current_submission: last, current_decision: DEC })])]) })
      click('Fix the reason')
      const dlg = await form()
      expect(scroll).not.toHaveBeenCalled()
      pick(dlg, 'Client request')
      expect(scroll).not.toHaveBeenCalled()
      pick(dlg, 'Emergency')
      expect(scroll).toHaveBeenCalledTimes(1)
      expect(scroll.mock.contexts[0]).toContainElement(within(dlg).getByRole('textbox'))
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })
})

describe('sevenDayRights', () => {
  // A read-restricted admin holding the SA role must not slip in through the operational role (matrix: the admin row alone judges an admin).
  it('turns a read-restricted admin away even with the sa role, and gives a write-restricted admin no buttons', () => {
    expect(sevenDayRights({ roles: ['admin', 'sa'], viewSA: false, editSA: true, active: true })).toEqual({ canView: false, canSubmit: false, canDecide: false })
    expect(sevenDayRights({ roles: ['admin'], viewSA: true, editSA: false, active: true })).toEqual({ canView: true, canSubmit: false, canDecide: false })
    expect(sevenDayRights({ roles: ['supervisor'], viewSA: false, editSA: false, active: true })).toEqual({ canView: true, canSubmit: false, canDecide: false })
  })
})

describe('changing a waiting reason', () => {
  const OLD = { ...SUB, id: 's-old', reason_preset: 'client_request' as const, reason_text: 'The store asked for one more day.', created_at: '2026-10-07T01:00:00Z' }
  const waiting = (id: string, date: string, n: number, sub: typeof SUB | typeof OLD, over: Partial<SevenDayDay> = {}) =>
    day(id, 'for_approval', { work_date: date, day_number: n, version: n, current_submission: sub, ...over })
  const openChange = async (days: SevenDayDay[], over: Partial<SevenDayQueueProps> = {}) => {
    renderQueue({ page: pageOf([group(days)]), ...over })
    toFiled()
    click('Change the reason')
    return form()
  }
  const sendButton = (dlg: HTMLElement) => within(dlg).getByRole('button', { name: 'Send' })
  const ticked = (dlg: HTMLElement) => within(dlg).getAllByRole('checkbox').map((c) => c.getAttribute('aria-checked') === 'true')

  // Send left on over the same words files them again and tells the approvers twice; a wrong version would be refused.
  it('starts from the reason sent, keeps Send off until it differs, and sends the days with their versions', async () => {
    answer(filedRow('a', 8))
    const dlg = await openChange([waiting('a', '2026-10-07', 7, SUB), waiting('b', '2026-10-08', 8, SUB)])
    expect(within(dlg).getByText('This replaces the reason already sent. The old one stays in History.')).toBeInTheDocument()
    expect(within(dlg).getByRole('radio', { name: 'No reliever available' })).toBeChecked()
    expect(within(dlg).getByRole('textbox')).toHaveValue('Reliever did not report for duty.')
    expect(sendButton(dlg)).toBeDisabled()
    typed(dlg, 'Reliever called in sick at the last minute.')
    send(dlg)
    await waitFor(() => expect(m.submitSevenDayCases).toHaveBeenCalled())
    expect(sent()).toEqual([{ ids: ['a', 'b'], versions: [7, 8], preset: 'no_reliever', text: 'Reliever called in sick at the last minute.', asked: true }])
  })

  // Every day ticked, one tap would write the new words over a day whose own reason was right.
  it('starts ticked only the days with the newest reason, inside the filter, each box naming its reason', async () => {
    const days = [waiting('a', '2026-10-07', 7, OLD), waiting('b', '2026-10-08', 8, SUB), waiting('c', '2026-10-09', 9, SUB, { detachment_id: 'det2' })]
    answer(filedRow('a', 8))
    const dlg = await openChange(days, { filters: { ...FILTERS, detachment: 'det1' } })
    expect(ticked(dlg)).toEqual([false, true, false])
    expect(within(dlg).getByText('The store asked for one more day.', { exact: false })).toBeInTheDocument()
    expect(within(dlg).getByRole('radio', { name: 'No reliever available' })).toBeChecked()
    // The old day ticked by hand now differs from the words in the form, so there is something to send.
    expect(sendButton(dlg)).toBeDisabled()
    fireEvent.click(within(dlg).getAllByRole('checkbox')[0])
    expect(sendButton(dlg)).toBeEnabled()
    // 'b' already says this: filed again it would carry this sender's name, who then could not approve it.
    send(dlg)
    await waitFor(() => expect(m.submitSevenDayCases).toHaveBeenCalled())
    expect(sent()).toEqual([{ ids: ['a'], versions: [7], preset: 'no_reliever', text: 'Reliever did not report for duty.', asked: true }])
  })
})
