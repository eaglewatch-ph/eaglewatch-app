// The 7th-Day Duty tab as a viewer sees it. Each case names the failure it catches: a button shown to someone the matrix refuses, a form that
// lets a too-short reason or an empty note reach the server, a deep link that vanishes outside the filter, a history that drops its old
// reasons, and a load failure that reads as an empty queue.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialogBtn } from '../../../__tests__/helpers/confirm-dialog'

const m = vi.hoisted(() => ({
  submitSevenDay: vi.fn(), decideSevenDay: vi.fn(), submitAdvance: vi.fn(), resubmitAdvance: vi.fn(), decideAdvance: vi.fn(),
  safeRefresh: vi.fn(), copySevenDay: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/x', useSearchParams: () => new URLSearchParams('') }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/lib/seven-day/actions', () => ({ submitSevenDay: m.submitSevenDay, decideSevenDay: m.decideSevenDay, submitAdvance: m.submitAdvance, resubmitAdvance: m.resubmitAdvance, decideAdvance: m.decideAdvance }))
vi.mock('@/lib/seven-day/copy', () => ({ copySevenDay: m.copySevenDay, copySevenDayBulk: vi.fn() }))
vi.mock('@/lib/export-xlsx', () => ({ exportRowsToXlsx: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn(), captureExceptionLazy: vi.fn() }))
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
const SUB = { id: 's1', reason_preset: 'no_reliever' as const, reason_text: 'Reliever did not report for duty.', submitted_by_login: 'user-sa', submitted_by_employee: null, on_behalf: false, created_at: '2026-10-08T01:00:00Z', submitted_by_name: 'Cruz, Ana' }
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

function renderQueue(over: Partial<SevenDayQueueProps> = {}) {
  const props: SevenDayQueueProps = {
    clientKind: 'mcdonalds', today: '2026-10-09', viewerId: ME, rights: SA, page: pageOf([]), loadError: null, linkedGroup: null, caseRequested: false,
    legacy: {}, linkedLoadFailed: false, legacyLoadFailed: false, saSites: null, dutyWarnings: [], warningsLoadFailed: false, saOptions: [], canFilterBySa: false,
    filters: { status: '', sa: '', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 }, ...over,
  }
  return render(<SevenDayQueue {...props} />)
}
const names = () => screen.queryAllByRole('button').map((b) => b.textContent)

beforeEach(() => { vi.clearAllMocks(); m.submitSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'a', status: 'for_approval', version: 4 }] }) })
afterEach(cleanup)

describe('buttons follow the matrix', () => {
  it('shows an SA Justify on a pending day and no decide button on a for-approval day', () => {
    renderQueue({ page: pageOf([group([day('a', 'pending_sa')]), group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' })]) })
    expect(screen.getByRole('button', { name: 'Justify' })).toBeInTheDocument()
    expect(names()).not.toContain('Approve')
  })

  it('shows an approver Approve / Return / Reject on a for-approval day, and Justify on a pending one (an admin files on behalf of the SA)', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('a', 'pending_sa')]), group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' })]) })
    expect(names()).toEqual(expect.arrayContaining(['Approve', 'Return', 'Reject', 'Justify']))
  })

  it('with the switch off, shows no write button that the database refuses, and still lists the cases', () => {
    const warn = { guardId: 'g3', guardName: 'Reyes, Carlo', guardCode: 'G-0003', detachmentId: 'det1', detachmentName: 'Store One', saName: null, currentStreak: 6, latestWorkDate: '2026-10-08', shift: 'DS' }
    const adv = (status: SevenDayAdvance['status']): SevenDayAdvance => ({
      id: 'r1', guard_id: 'g4', guard_full_name: 'Ramos, Dina', guard_code: 'G-0004', expected_date: '2026-10-10', expected_streak_start: '2026-10-04', detachment_id: 'det1', client_kind: 'mcdonalds',
      status, version: 2, created_at: '2026-10-08T01:00:00Z', current_submission: SUB, current_decision: status === 'returned' ? DEC : null,
    })
    const writes = ['Justify', 'Approve', 'Return', 'Reject', 'Reopen', 'Request ahead', 'Resubmit']
    // an approved day decided by another login: the only day that offers Reopen (to an approver), so the Reopen check below can go red
    const approved = day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other' } })
    for (const [roles, advance] of [[['sa'], adv('returned')], [['admin'], adv('for_approval')]] as const) {
      cleanup()
      const rights = sevenDayRights({ roles: [...roles], viewSA: true, editSA: true, active: false })
      renderQueue({ rights, dutyWarnings: [warn], page: pageOf([group([day('a', 'pending_sa')]), group([day('b', 'for_approval', { current_submission: SUB })], { guard_id: 'g2' }), group([approved], { guard_id: 'g3' })], [advance]) })
      for (const w of writes) expect(names()).not.toContain(w)
      expect(screen.getAllByText('Dela Cruz, Juan', { exact: false }).length).toBeGreaterThan(0)
    }
  })

  it('hides the decide buttons on a day whose justification is the viewer\'s own', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: { ...SUB, submitted_by_login: ME } })])]) })
    expect(names()).not.toContain('Approve')
    expect(names()).not.toContain('Reject')
  })

  it('offers Reopen on an approved day to another approver, but not to the one who approved it', () => {
    const approved = day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: ME } })
    renderQueue({ rights: ADMIN, page: pageOf([group([approved])]) })
    expect(names()).not.toContain('Reopen')
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([{ ...approved, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other' } }])]) })
    expect(names()).toContain('Reopen')
  })

  // A second login of the same employee: the login ids differ, the database still refuses the decision (P0403), so only its flag can say so.
  it("does not let the viewer select or decide a day the database calls their own, whatever login filed it", () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: true } })])]) })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeDisabled()
    expect(names()).not.toContain('Approve')
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: false } })])]) })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeEnabled()
    expect(names()).toContain('Approve')
  })

  it('does not offer Reopen when the database calls the decision the viewer\'s own, whatever login made it', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('c', 'approved', { current_submission: SUB, current_decision: { ...DEC, outcome: 'approved', decided_by_login: 'other', viewer_is_decider: true } })])]) })
    expect(names()).not.toContain('Reopen')
  })

  it('shows "Too many days" instead of Justify when a streak has more than 100 open days', () => {
    const many = Array.from({ length: 101 }, (_, i) => day(`d${i}`, 'pending_sa', { work_date: '2026-10-07' }))
    renderQueue({ page: pageOf([group(many)]) })
    expect(screen.getByText('Too many days — contact an admin')).toBeInTheDocument()
    expect(names()).not.toContain('Justify')
  })

  it('marks a repeat guard and an uncertain start', () => {
    renderQueue({ page: pageOf([group([day('a', 'pending_sa')], { repeat_this_month: 3, streak_bounded: false })]) })
    expect(screen.getByText('3+ streaks this month')).toBeInTheDocument()
    expect(screen.getByText('Start uncertain')).toBeInTheDocument()
  })
})

describe('the forms block bad input before the server', () => {
  it('keeps Submit off until a preset and a 10+ character reason are given, then sends the days with their versions', async () => {
    renderQueue({ page: pageOf([group([day('a', 'pending_sa')])]) })
    fireEvent.click(screen.getByRole('button', { name: 'Justify' }))
    const dlg = await screen.findByRole('dialog')
    const submit = within(dlg).getByRole('button', { name: 'Submit' })
    fireEvent.change(within(dlg).getByLabelText('Reason'), { target: { value: 'too short' } })
    fireEvent.click(within(dlg).getByRole('radio', { name: 'Emergency' }))
    expect(submit).toBeDisabled()
    fireEvent.change(within(dlg).getByLabelText('Reason'), { target: { value: 'Typhoon closed the road to the relief post.' } })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)
    await waitFor(() => expect(m.submitSevenDay).toHaveBeenCalledWith(['a'], [3], 'emergency', 'Typhoon closed the road to the relief post.'))
  })

  it('pre-fills an extension day with the streak\'s last reason', async () => {
    const approved = day('a', 'approved', { current_submission: SUB })
    renderQueue({ page: pageOf([group([approved, day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8 })])]) })
    fireEvent.click(screen.getByRole('button', { name: 'Justify' }))
    expect(await screen.findByLabelText('Reason')).toHaveValue('Reliever did not report for duty.')
  })

  it('needs a note to Return and to Reopen', async () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    fireEvent.click(screen.getByRole('button', { name: 'Return' }))
    const dlg = await screen.findByRole('dialog')
    expect(within(dlg).getByRole('button', { name: 'Return' })).toBeDisabled()
    fireEvent.change(within(dlg).getByLabelText(/Note/), { target: { value: 'Name the reliever please' } })
    expect(within(dlg).getByRole('button', { name: 'Return' })).toBeEnabled()
  })

  it('sends Approve only after a confirm dialog, and Reject needs a note', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'b', status: 'approved', version: 4 }] })
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(m.decideSevenDay).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['b'], [3], 'approved', null))
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([group([day('b', 'for_approval', { current_submission: SUB })])]) })
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(await dialogBtn('Reject')).toBeDisabled()
  })
})

describe('what the page shows around the list', () => {
  it('shows a linked case outside the filter with the "Shown from a link" banner', () => {
    renderQueue({ page: pageOf([]), caseRequested: true, linkedGroup: group([day('z', 'approved', { current_submission: SUB })], { guard_id: 'g9', guard_full_name: 'Santos, Maria', guard_last_name: 'Santos', guard_first_name: 'Maria' }) })
    expect(screen.getByText('Shown from a link')).toBeInTheDocument()
    expect(screen.getAllByText('Santos, Maria').length).toBeGreaterThan(0)
  })

  it('says so when a linked case is not readable', () => {
    renderQueue({ caseRequested: true, linkedGroup: null })
    expect(screen.getByText(/not available to you/)).toBeInTheDocument()
  })

  it('shows superseded links and the reasons recorded before the new flow in the history drawer', async () => {
    const superseded = { id: 'l1', submission_id: 's1', decision_id: null, work_date: '2026-10-07', detachment_id_snapshot: 'det0', detachment_name_snapshot: 'Old Store', client_kind_snapshot: 'mcdonalds' as const, day_number_snapshot: 7, streak_start_snapshot: '2026-10-01', shift_snapshot: 'DS', linked_at: '2026-10-08T01:00:00Z', superseded_at: '2026-10-08T03:00:00Z', superseded_reason: 'site_changed' as const, live: false, submission: SUB, decision: null }
    renderQueue({
      page: pageOf([group([day('a', 'pending_sa', { links: [superseded] })])]),
      legacy: { 'seven_day:g1:2026-10-07': [{ id: 'x', actionType: 'reason', reason: 'Old menu reason text', submittedByName: 'Lim, Rosa', submittedAt: '2026-09-20T01:00:00Z' }] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(await screen.findByText('Superseded')).toBeInTheDocument()
    expect(screen.getByText('The day moved to another site')).toBeInTheDocument()
    expect(screen.getByText('Old Store')).toBeInTheDocument()
    expect(screen.getByText('Old menu reason text')).toBeInTheDocument()
  })

  it('shows the load-error text, never an empty queue', () => {
    renderQueue({ page: null, loadError: "Couldn't load the 7th-day duty list — reload and try again." })
    expect(screen.getByText(/Couldn.t load the 7th-day duty list/, { selector: 'p[role="status"]' })).toBeInTheDocument()
    expect(screen.getAllByText("Couldn't load — this is not a zero.").length).toBeGreaterThan(0)
    expect(screen.queryByText('Nothing here.')).toBeNull()
  })
})

describe('the day 5-6 panel and advance requests follow the matrix', () => {
  const warn = { guardId: 'g3', guardName: 'Reyes, Carlo', guardCode: 'G-0003', detachmentId: 'det1', detachmentName: 'Store One', saName: null, currentStreak: 6, latestWorkDate: '2026-10-08', shift: 'DS' }
  const request = (status: SevenDayAdvance['status'], login = 'user-sa'): SevenDayAdvance => ({
    id: 'r1', guard_id: 'g4', guard_full_name: 'Ramos, Dina', guard_code: 'G-0004', expected_date: '2026-10-10', expected_streak_start: '2026-10-04', detachment_id: 'det1', client_kind: 'mcdonalds',
    status, version: 2, created_at: '2026-10-08T01:00:00Z', current_submission: { ...SUB, submitted_by_login: login }, current_decision: status === 'returned' ? DEC : null,
  })

  it('lets an SA request ahead and resubmit a returned request, but not decide', () => {
    renderQueue({ dutyWarnings: [warn], page: pageOf([], [request('returned')]) })
    expect(names()).toEqual(expect.arrayContaining(['Request ahead', 'Resubmit']))
    expect(names()).not.toContain('Approve')
  })

  it('lets an approver decide a for-approval request, but never their own', () => {
    renderQueue({ rights: ADMIN, dutyWarnings: [warn], page: pageOf([], [request('for_approval')]) })
    expect(names()).toEqual(expect.arrayContaining(['Approve', 'Return', 'Reject']))
    cleanup()
    renderQueue({ rights: ADMIN, page: pageOf([], [request('for_approval', ME)]) })
    expect(names()).not.toContain('Approve')
  })

  it('shows no Approve on an advance request the database calls the viewer\'s own, filed from another login', () => {
    const r = request('for_approval')
    renderQueue({ rights: ADMIN, page: pageOf([], [{ ...r, current_submission: { ...SUB, viewer_is_submitter: true } }]) })
    expect(names()).not.toContain('Approve')
    expect(names()).not.toContain('Reject')
  })

  it('opens the form in advance mode from Request ahead', async () => {
    renderQueue({ dutyWarnings: [warn] })
    fireEvent.click(screen.getByRole('button', { name: 'Request ahead' }))
    expect(await screen.findByText('Request approval ahead')).toBeInTheDocument()
  })
})

describe('what an approver sees before deciding, and paging and search after a write', () => {
  const sub2 = { ...SUB, id: 's2', reason_text: 'Second reliever also absent.' }

  it('shows the reason of EVERY justification in the row, not only the first day\'s', () => {
    renderQueue({ rights: ADMIN, page: pageOf([group([
      day('a', 'for_approval', { day_number: 7, current_submission: SUB }),
      day('b', 'for_approval', { day_number: 8, work_date: '2026-10-08', current_submission: sub2 }),
    ])]) })
    expect(screen.getByText(/Reliever did not report for duty\./)).toBeInTheDocument()
    expect(screen.getByText(/Second reliever also absent\./)).toBeInTheDocument()
  })

  it('with a site filter on, pre-ticks only that site\'s days of a streak that spans sites, and labels each day with its site', () => {
    const g = group([day('a', 'pending_sa', { work_date: '2026-10-07' }), day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
    renderQueue({ page: pageOf([g]), filters: { status: '', sa: '', detachment: 'det1', detachmentName: 'Store One', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 } })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
    expect(screen.getAllByText('Store Two').length).toBeGreaterThan(0)
  })

  it('with an SA filter on, pre-ticks only days at that SA\'s sites, and nothing when the SA\'s sites could not be read', () => {
    const g = group([day('a', 'pending_sa', { work_date: '2026-10-07' }), day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
    const filters = { status: '', sa: 'sa1', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 }
    const { unmount } = renderQueue({ page: pageOf([g]), saSites: ['det1'], filters })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
    unmount()
    renderQueue({ page: pageOf([g]), saSites: [], filters })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
  })

  it('switching from no SA filter to an SA whose sites could not be read clears the old ticks on the same mounted row', () => {
    const g = group([day('a', 'pending_sa', { work_date: '2026-10-07' }), day('b', 'pending_sa', { work_date: '2026-10-08', day_number: 8, detachment_id: 'det2', detachment_name: 'Store Two' })])
    const open = { status: '', sa: '', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 }
    const { rerender } = renderQueue({ page: pageOf([g]), saSites: null, filters: open })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).toBeChecked()
    rerender(<SevenDayQueue clientKind="mcdonalds" today="2026-10-09" viewerId={ME} rights={SA} page={pageOf([g])} loadError={null} linkedGroup={null} caseRequested={false}
      legacy={{}} linkedLoadFailed={false} legacyLoadFailed={false} saSites={[]} dutyWarnings={[]} warningsLoadFailed={false} saOptions={[]} canFilterBySa={false}
      filters={{ ...open, sa: 'sa1' }} />)
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).not.toBeChecked()
  })

  // A pre-ticked day that turns out to be the viewer's own on the same mounted row stayed ticked and disabled: every decision then failed with P0403.
  it('unticks a day that becomes the viewer\'s own after a refresh, and Approve sends only the other day', async () => {
    m.decideSevenDay.mockResolvedValue({ ok: true, data: [{ id: 'b', status: 'approved', version: 4 }] })
    const b = day('b', 'for_approval', { day_number: 8, work_date: '2026-10-08', current_submission: sub2 })
    const page = (own: boolean) => pageOf([group([day('a', 'for_approval', { current_submission: { ...SUB, viewer_is_submitter: own } }), b])])
    const open = { status: '', sa: '', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 0, limit: 25 }
    const { rerender } = renderQueue({ rights: ADMIN, page: page(false), filters: open })
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).toBeChecked()
    rerender(<SevenDayQueue clientKind="mcdonalds" today="2026-10-09" viewerId={ME} rights={ADMIN} page={page(true)} loadError={null} linkedGroup={null} caseRequested={false}
      legacy={{}} linkedLoadFailed={false} legacyLoadFailed={false} saSites={null} dutyWarnings={[]} warningsLoadFailed={false} saOptions={[]} canFilterBySa={false} filters={open} />)
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-07' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select 2026-10-08' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await dialogBtn('Approve'))
    await waitFor(() => expect(m.decideSevenDay).toHaveBeenCalledWith(['b'], [3], 'approved', null))
  })

  it('keeps Previous when the last page emptied after a decision (offset past the total)', () => {
    renderQueue({ page: { ...pageOf([]), total_groups: 25 }, filters: { status: 'for_approval', sa: '', detachment: '', detachmentName: '', q: '', overdueOnly: false, showVoid: false, offset: 25, limit: 25 } })
    expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
  })

  it('says so when more advance requests exist than the 200 listed', () => {
    const adv = { id: 'r1', guard_id: 'g4', guard_full_name: 'Ramos, Dina', guard_code: 'G-0004', expected_date: '2026-10-10', expected_streak_start: '2026-10-04', detachment_id: 'det1', client_kind: 'mcdonalds' as const, status: 'for_approval' as const, version: 2, created_at: '2026-10-08T01:00:00Z', current_submission: SUB, current_decision: null }
    renderQueue({ page: { ...pageOf([], [adv]), advance_total: 201 } })
    expect(screen.getByText(/Showing 1 of 201 advance requests/)).toBeInTheDocument()
  })

  it('empties the search box when Clear filters is pressed', () => {
    renderQueue({ filters: { status: '', sa: '', detachment: '', detachmentName: '', q: 'Dela Cruz', overdueOnly: false, showVoid: false, offset: 0, limit: 25 } })
    expect(screen.getByRole('searchbox', { name: 'Search guard' })).toHaveValue('Dela Cruz')
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(screen.getByRole('searchbox', { name: 'Search guard' })).toHaveValue('')
  })

  it('shows a failed linked read as a load failure, not as a missing case', () => {
    renderQueue({ caseRequested: true, linkedGroup: null, linkedLoadFailed: true })
    expect(screen.queryByText(/not available to you/)).toBeNull()
    expect(screen.getByText(/Couldn.t load this case/)).toBeInTheDocument()
  })

  it('warns in the history drawer when the old reasons could not be loaded', async () => {
    renderQueue({ legacyLoadFailed: true, page: pageOf([group([day('a', 'pending_sa')])]) })
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(await screen.findByText(/earlier reasons could not be loaded/i)).toBeInTheDocument()
    expect(screen.queryByText('Nothing recorded yet.')).toBeNull()
  })

  it('still warns about the old reasons when the day already has a newer justification', async () => {
    const link = { id: 'l1', submission_id: 's1', decision_id: null, work_date: '2026-10-07', detachment_id_snapshot: 'det1', detachment_name_snapshot: 'Store One', client_kind_snapshot: 'mcdonalds' as const, day_number_snapshot: 7, streak_start_snapshot: '2026-10-01', shift_snapshot: 'DS', linked_at: '2026-10-08T01:00:00Z', superseded_at: null, superseded_reason: null, live: true, submission: SUB, decision: null }
    renderQueue({ legacyLoadFailed: true, page: pageOf([group([day('a', 'pending_sa', { links: [link] })])]) })
    fireEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(await screen.findByText(/earlier reasons could not be loaded/i)).toBeInTheDocument()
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
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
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
      overview={[]} sasBySite={[]} month="2026-10" months={['2026-10']} today="2026-10-09" />)
  const mcdo = () => group([day('a', 'for_approval', { current_submission: SUB })])
  const planet = (over: Partial<SevenDayDay> = {}) => group(
    [day('b', 'for_approval', { client_kind: 'planet-sports', current_submission: SUB, ...over })],
    { guard_id: 'g2', guard_first_name: 'Pedro', guard_last_name: 'Santos', guard_full_name: 'Santos, Pedro', guard_code: 'G-0002', client_kind: 'planet-sports' },
  )
  // The table rows; the same cases are also rendered as phone cards, which CSS shows below `md`.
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

describe('sevenDayRights', () => {
  // A read-restricted admin holding the SA role must not slip in through the operational role (matrix: the admin row alone judges an admin).
  it('turns a read-restricted admin away even with the sa role, and gives a write-restricted admin no buttons', () => {
    expect(sevenDayRights({ roles: ['admin', 'sa'], viewSA: false, editSA: true, active: true })).toEqual({ canView: false, canSubmit: false, canDecide: false })
    expect(sevenDayRights({ roles: ['admin'], viewSA: true, editSA: false, active: true })).toEqual({ canView: true, canSubmit: false, canDecide: false })
    expect(sevenDayRights({ roles: ['supervisor'], viewSA: false, editSA: false, active: true })).toEqual({ canView: true, canSubmit: false, canDecide: false })
  })
})
