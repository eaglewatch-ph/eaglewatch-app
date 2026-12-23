import { describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

// The page-reset effect must fire on a search/filter change only. A router.refresh() hands the
// client a fresh-but-equal `rows` array; if that re-ran the effect, the admin would be thrown
// back to page 1 mid-review.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }))
const safeRefresh = vi.hoisted(() => vi.fn(async (_opts?: { startTransition?: (cb: () => unknown) => void }): Promise<string | void> => {}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))
const failed = { ok: false as const, error: 'nope' } // a refused call: toast, no page reload
vi.mock('../../actions', () => ({
  queueNoticeRemail: vi.fn(async () => failed), repairRemailDesync: vi.fn(), bulkQueueRemail: vi.fn(), bulkAcknowledgeReturned: vi.fn(),
  uploadNoticeProof: vi.fn(), getNoticeProofUrl: vi.fn(), removeNoticeProof: vi.fn(async () => failed), setNoticeDelivery: vi.fn(async () => failed),
  regenerateNoticeFromSnapshot: vi.fn(), cancelNoticeRemail: vi.fn(), clearConfirmedCase: vi.fn(async () => failed),
}))
vi.mock('../../batch/actions', () => ({ getSignedLetterUrl: vi.fn() }))
vi.mock('@/components/awol/AddressEditDialog', () => ({ default: ({ guardName }: { guardName: string }) => <div data-testid="address-dialog">{guardName}</div> }))
vi.mock('@/components/awol/MarkReturnedDialog', () => ({ default: () => null }))
vi.mock('@/components/awol/FileDisciplineDialog', () => ({ default: () => null }))
// Render the menu content inline: Radix opens it on pointer events jsdom does not synthesise.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  const Item = ({ children, onClick, onSelect, disabled }: { children?: React.ReactNode; onClick?: () => void; onSelect?: (e: Event) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => { onClick?.(); onSelect?.(new Event('select')) }}>{children}</button>
  )
  return { DropdownMenu: Pass, DropdownMenuTrigger: Pass, DropdownMenuContent: Pass, DropdownMenuItem: Item, DropdownMenuSeparator: () => <hr /> }
})

// jsdom has neither; the focus-row scroll effect calls both.
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
Element.prototype.scrollIntoView ??= vi.fn()

import ActiveNoticesClient, { type ActiveRow, type NoticeItem } from '../ActiveNoticesClient'
import { toast } from 'sonner'
import { SIGNED_OUT_DIGEST } from '@/lib/auth/signed-out'
import { failedText } from '@/lib/ui/failure-text'
import { bulkQueueRemail, clearConfirmedCase, queueNoticeRemail, removeNoticeProof, setNoticeDelivery } from '../../actions'

const row = (n: number): ActiveRow => ({
  id: `c${n}`,
  employeeId: `e${n}`,
  detachmentId: 'd1',
  name: `Guard ${String(n).padStart(2, '0')}`,
  guardCode: `G${n}`,
  contactNumber: null,
  address: { street: '', barangay: '', city: '', postalCode: '' },
  detachment: 'Alpha',
  lastDuty: '2026-09-30',
  lastDayOff: null,
  shift: null,
  reason: 'AWOL',
  periodCode: null,
  holdState: 'none',
  sequence: 1,
  agingDays: 5,
  priorCount: 0,
  dueNextSequence: null,
  dueMissingFields: [],
  notices: [null, null, null, null],
  noticeItems: [],
  pendingRbtd: null,
  returnedInfo: {
    needsFollowUp: false, noticeId: null, sequence: null, returnedAt: null, returnedReason: null,
    agingDays: null, tone: 'neutral' as never, resolution: null, resolutionNote: null, remailedAt: null,
    activeRemailId: null, bounces: 0, awaitingOutcome: false, desynced: false,
  },
  linkedIas: null,
})

// 20 rows > PAGE_SIZE (15) -> two pages.
const makeRows = () => Array.from({ length: 20 }, (_, i) => row(i + 1))

// Lets the awaited save/probe chain finish and React commit it inside act(), so a 'stays locked' check runs after the state has settled, not after a wall-clock guess.
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

const currentPage = () => screen.getByRole('button', { current: 'page' }).textContent

describe('ActiveNoticesClient paging', () => {
  it('keeps the admin on page 2 when a refresh delivers a fresh-but-equal rows array', () => {
    const view = render(<ActiveNoticesClient rows={makeRows()} exportPath="/x" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }))
    expect(currentPage()).toBe('2')

    view.rerender(<ActiveNoticesClient rows={makeRows()} exportPath="/x" canEdit />)
    expect(currentPage()).toBe('2')
  })

  it('still resets to page 1 when the search changes', () => {
    render(<ActiveNoticesClient rows={makeRows()} exportPath="/x" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Guard 1' } })
    expect(screen.queryByRole('button', { current: 'page' })).toBeNull() // <= 15 matches: no pager
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Guard' } })
    expect(currentPage()).toBe('1')
  })

  it('jumps to the page holding the deep-linked guard when the search changes', () => {
    // e18 sits at index 17 -> page 2. Typing a search that still contains them must land on
    // their page, not page 1 (the effect reads the latest filtered rows + focus id).
    render(<ActiveNoticesClient rows={makeRows()} exportPath="/x" canEdit focusEmployeeId="e18" />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Guard' } })
    expect(currentPage()).toBe('2')
  })
})

// ─── Row actions: page-owned dialogs and the main button ───────────────────────

const ADDRESS = { street: '1 Main St', barangay: 'Poblacion', city: 'Davao', postalCode: '8000' }
const notice = (id: string, over: Partial<NoticeItem> = {}): NoticeItem => ({
  id, sequence: 1, pdfPath: null, deliveryStatus: 'mailed', proofPath: null, batchId: null,
  returnedResolution: null, activeRemailId: null, remailPdfPath: null, ...over,
})
/** A case whose only letter came back and has no re-mail queued. */
const returnedRow = (n: number): ActiveRow => ({
  ...row(n),
  address: ADDRESS,
  notices: [{ date_sent: '2026-10-01', rr: null }, null, null, null],
  noticeItems: [notice(`n${n}`, { deliveryStatus: 'returned' })],
  returnedInfo: { ...row(n).returnedInfo, needsFollowUp: true, noticeId: `n${n}` },
})

/** A case whose latest letter went out with no result yet, with a PDF on file. */
const awaitingRow = (n: number): ActiveRow => ({
  ...row(n),
  address: ADDRESS,
  notices: [{ date_sent: '2026-10-01', rr: null }, null, null, null],
  noticeItems: [notice(`n${n}`, { pdfPath: 'letter.pdf' })],
  returnedInfo: { ...row(n).returnedInfo, noticeId: `n${n}`, awaitingOutcome: true },
})

// ResponsiveTable renders the phone cards AND the table (CSS shows one), so every row control exists twice: query the table's copy.
const table = () => within(screen.getByRole('table'))

describe('ActiveNoticesClient row actions', () => {
  it('main button: "Queue re-mail" acts on its own row\'s latest notice, "Add address" opens the one address dialog for its own guard', async () => {
    // A bound-to-the-wrong-row main button would queue Guard 02's letter or show Guard 02's address.
    render(<ActiveNoticesClient rows={[row(1), returnedRow(2), returnedRow(3)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByRole('button', { name: 'Queue re-mail for Guard 03' }))
    expect(queueNoticeRemail).toHaveBeenCalledTimes(1)
    expect(queueNoticeRemail).toHaveBeenCalledWith('n3')

    const add = table().getByRole('button', { name: 'Add address for Guard 01' })
    await waitFor(() => expect(add).toBeEnabled()) // buttons rest while the re-mail call is in flight
    fireEvent.click(add)
    expect(screen.getAllByTestId('address-dialog').map((d) => d.textContent)).toEqual(['Guard 01'])
  })

  it('main button: "Mark delivered" asks first in the standard confirm naming the guard; Cancel writes nothing, Confirm marks that row\'s notice', async () => {
    // A one-click mark would record a delivery that cannot be set back to mailed from the app.
    render(<ActiveNoticesClient rows={[awaitingRow(4), awaitingRow(5)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByRole('button', { name: 'Mark delivered for Guard 05' }))
    expect(await dialog()).toHaveTextContent('Mark the 1st notice to Guard 05 delivered?')
    expect(setNoticeDelivery).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(setNoticeDelivery).not.toHaveBeenCalled()

    fireEvent.click(table().getByRole('button', { name: 'Mark delivered for Guard 05' }))
    fireEvent.click(await dialogBtn('Mark delivered'))
    await waitFor(() => expect(setNoticeDelivery).toHaveBeenCalledWith({ noticeId: 'n5', status: 'delivered' }))
  })

  it('main button: "Mark delivered" names the notice by its own sequence, not its position in the list', async () => {
    // A case holding letters 1 and 3 (2 never made): naming by position would ask about the "2nd" notice while writing the 3rd.
    const r: ActiveRow = { ...awaitingRow(9), returnedInfo: { ...awaitingRow(9).returnedInfo, noticeId: 'n9c' }, noticeItems: [notice('n9a', { sequence: 1, deliveryStatus: 'delivered' }), notice('n9c', { sequence: 3, pdfPath: 'letter.pdf' })] }
    render(<ActiveNoticesClient rows={[r]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByRole('button', { name: 'Mark delivered for Guard 09' }))
    expect(await dialog()).toHaveTextContent('Mark the 3rd notice to Guard 09 delivered?')
    fireEvent.click(await dialogBtn('Mark delivered'))
    await waitFor(() => expect(setNoticeDelivery).toHaveBeenCalledWith({ noticeId: 'n9c', status: 'delivered' }))
  })

  it('a viewer sees "View letter" on an awaiting-outcome row, never the "Mark delivered" write step', () => {
    // A write step moved outside the canEdit gate would offer viewers a button the server refuses.
    render(<ActiveNoticesClient rows={[awaitingRow(6)]} exportPath="/x" canEdit={false} />)
    expect(table().getByRole('button', { name: 'View letter for Guard 06' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark delivered for Guard 06' })).toBeNull()
  })

  it('while one row action is in flight, another row\'s server-call menu item and Remove proof confirm are disabled, not silently dropped', async () => {
    // runRowAction ignores a second call while busy: an enabled control would swallow the click and leave the proof attached with no message.
    const slow = deferred<typeof failed>()
    vi.mocked(queueNoticeRemail).mockImplementationOnce(() => slow.promise)
    const withProof: ActiveRow = { ...row(8), noticeItems: [notice('nP8', { proofPath: 'proof.pdf', deliveryStatus: 'delivered' })] }
    render(<ActiveNoticesClient rows={[returnedRow(7), withProof]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByRole('button', { name: 'Queue re-mail for Guard 07' }))
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 07' })).toBeDisabled())
    expect(table().getByRole('button', { name: 'View proof' })).toBeDisabled()
    // These two open dialogs that call the server directly (outside runRowAction): enabled, they could race the pending re-mail on the same notice.
    expect(table().getByRole('button', { name: 'Stop chasing this letter…' })).toBeDisabled()
    for (const b of table().getAllByRole('button', { name: 'Mark returned' })) expect(b).toBeDisabled()

    fireEvent.click(table().getByText('Remove proof'))
    expect(await dialogBtn('Remove proof')).toBeDisabled()
    expect(removeNoticeProof).not.toHaveBeenCalled()
    slow.resolve(failed)
    await waitFor(async () => expect(await dialogBtn('Remove proof')).toBeEnabled())
  })

  it('opening Clear on row 2 mounts exactly one Clear dialog, and it files row 2\'s case', async () => {
    // One dialog per row would leave N copies mounted; a hoisted one bound to the wrong row would clear case c1.
    render(<ActiveNoticesClient rows={[row(1), row(2)]} exportPath="/x" canEdit />)
    expect(screen.queryAllByRole('dialog')).toHaveLength(0)
    fireEvent.click(table().getAllByText('Clear: guard was on leave')[1])
    const open = screen.getAllByRole('dialog')
    expect(open).toHaveLength(1)
    const [start, end] = Array.from(open[0].querySelectorAll('input[type="date"]'))
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    fireEvent.change(within(open[0]).getByRole('textbox'), { target: { value: 'Approved sick leave' } })
    fireEvent.click(within(open[0]).getByRole('button', { name: 'Clear case' }))
    await waitFor(() => expect(clearConfirmedCase).toHaveBeenCalledTimes(1))
    expect(clearConfirmedCase).toHaveBeenCalledWith(expect.objectContaining({ caseId: 'c2' }))
  })

  it('a slow Clear save for row 1, answered after row 2\'s Clear dialog was opened, leaves row 2\'s dialog and its typed reason open, and refreshes in place (#3376)', async () => {
    // The shared dialog calls onOpenChange(false) once its awaited save returns; an unscoped close would discard the second guard's typed input,
    // and a location.reload() after it would discard it in a real browser (jsdom does not navigate, so the reload is spied).
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    safeRefresh.mockClear()
    const slow = deferred<{ ok: true }>()
    vi.mocked(clearConfirmedCase).mockClear()
    vi.mocked(clearConfirmedCase).mockImplementationOnce(() => slow.promise as never)
    render(<ActiveNoticesClient rows={[row(1), row(2)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getAllByText('Clear: guard was on leave')[0])
    const first = screen.getByRole('dialog')
    const [start, end] = Array.from(first.querySelectorAll('input[type="date"]'))
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    fireEvent.change(within(first).getByRole('textbox'), { target: { value: 'Approved sick leave' } })
    fireEvent.click(within(first).getByRole('button', { name: 'Clear case' }))
    await waitFor(() => expect(clearConfirmedCase).toHaveBeenCalledTimes(1))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(table().getAllByText('Clear: guard was on leave')[1])
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'Second guard reason' } })
    slow.resolve({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    expect((within(screen.getByRole('dialog')).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Second guard reason')
    expect(reload).not.toHaveBeenCalled()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('after a saved Clear the row stays locked until the refreshed rows land, so its old actions cannot be fired on the stale row', async () => {
    // safeRefresh resolves once router.refresh() is issued; without the row transition the stale "Queue re-mail" stayed clickable during the re-read.
    const landed = deferred<void>()
    safeRefresh.mockImplementationOnce(async (opts) => { opts?.startTransition?.(() => landed.promise) })
    vi.mocked(clearConfirmedCase).mockImplementationOnce(async () => ({ ok: true }) as never)
    render(<ActiveNoticesClient rows={[returnedRow(1)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByText('Clear: guard was on leave'))
    const dlg = screen.getByRole('dialog')
    const [start, end] = Array.from(dlg.querySelectorAll('input[type="date"]'))
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    fireEvent.change(within(dlg).getByRole('textbox'), { target: { value: 'Approved sick leave' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Clear case' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeDisabled())
    landed.resolve()
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeEnabled())
  })

  it('a saved Clear whose re-read finds the server unreachable keeps the stale row locked until fresh rows arrive', async () => {
    // Catches: the transition ending on 'unreachable' and the stale "Queue re-mail" becoming clickable again on a case that was just cleared.
    safeRefresh.mockClear()
    safeRefresh.mockImplementationOnce(async () => 'unreachable')
    vi.mocked(clearConfirmedCase).mockImplementationOnce(async () => ({ ok: true }) as never)
    const view = render(<ActiveNoticesClient rows={[returnedRow(1)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByText('Clear: guard was on leave'))
    const dlg = screen.getByRole('dialog')
    const [start, end] = Array.from(dlg.querySelectorAll('input[type="date"]'))
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    fireEvent.change(within(dlg).getByRole('textbox'), { target: { value: 'Approved sick leave' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Clear case' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeDisabled()
    view.rerender(<ActiveNoticesClient rows={[returnedRow(1)]} exportPath="/x" canEdit />) // the refreshed rows land
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeEnabled())
  })

  it('while a saved Clear is still probing reachability, the bulk "Queue re-mail" is disabled, so a letter written off one by one cannot be re-queued from the stale selection', async () => {
    // The real safeRefresh awaits its probe BEFORE calling the passed transition: the bulk button must be locked from the save, not from the transition.
    safeRefresh.mockClear()
    const probe = deferred<void>()
    const landed = deferred<void>()
    safeRefresh.mockImplementationOnce(async (opts) => { await probe.promise; opts?.startTransition?.(() => landed.promise) })
    vi.mocked(clearConfirmedCase).mockImplementationOnce(async () => ({ ok: true }) as never)
    render(<ActiveNoticesClient rows={[returnedRow(1), returnedRow(2)]} exportPath="/x" canEdit initialFilter="returned" />)
    fireEvent.click(table().getByRole('checkbox', { name: "Select Guard 02's returned letter" }))
    expect(screen.getByRole('button', { name: 'Queue re-mail (1)' })).toBeEnabled()
    fireEvent.click(table().getAllByText('Clear: guard was on leave')[0])
    const dlg = screen.getByRole('dialog')
    const [start, end] = Array.from(dlg.querySelectorAll('input[type="date"]'))
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    fireEvent.change(within(dlg).getByRole('textbox'), { target: { value: 'Approved sick leave' } })
    fireEvent.click(within(dlg).getByRole('button', { name: 'Clear case' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Queue re-mail (1)' })).toBeDisabled())
    probe.resolve()
    landed.resolve()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Queue re-mail (1)' })).toBeEnabled())
  })

  it('a letter that stops needing follow-up after a refresh (written off one by one) drops out of the bulk selection; the others stay selected', () => {
    // The in-place refresh keeps the selection (a reload used to clear it): a stale id would let "Queue re-mail (N)" re-queue a written-off letter.
    const view = render(<ActiveNoticesClient rows={[returnedRow(1), returnedRow(2)]} exportPath="/x" canEdit initialFilter="returned" />)
    fireEvent.click(table().getByRole('checkbox', { name: "Select Guard 01's returned letter" }))
    fireEvent.click(table().getByRole('checkbox', { name: "Select Guard 02's returned letter" }))
    expect(screen.getByRole('button', { name: 'Queue re-mail (2)' })).toBeInTheDocument()
    const writtenOff: ActiveRow = { ...returnedRow(1), returnedInfo: { ...returnedRow(1).returnedInfo, needsFollowUp: false } }
    view.rerender(<ActiveNoticesClient rows={[writtenOff, returnedRow(2)]} exportPath="/x" canEdit initialFilter="returned" />)
    expect(screen.getByRole('button', { name: 'Queue re-mail (1)' })).toBeInTheDocument()
  })

  it('Remove proof asks first in the standard destructive confirm; Cancel removes nothing, Confirm removes that notice\'s proof', async () => {
    // A direct delete on click would destroy a delivery proof with no way back.
    const r: ActiveRow = { ...returnedRow(1), noticeItems: [notice('nP', { proofPath: 'proof.pdf', deliveryStatus: 'delivered' })] }
    render(<ActiveNoticesClient rows={[r]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByText('Remove proof'))
    await dialog()
    expect(await dialogBtn('Remove proof')).toHaveAttribute('data-variant', 'destructive')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeNoticeProof).not.toHaveBeenCalled()

    fireEvent.click(table().getByText('Remove proof'))
    fireEvent.click(await dialogBtn('Remove proof'))
    await waitFor(() => expect(removeNoticeProof).toHaveBeenCalledWith('nP'))
  })

  it('a row action whose server call rejects toasts the failure and re-reads the list once; a signed-out rejection does not re-read', async () => {
    // Without the recovery re-read the list stays stale after a lost response, still offering an action the server may have done. A re-read for a signed-out rejection is pointless.
    vi.mocked(toast.error).mockClear()
    safeRefresh.mockClear()
    vi.mocked(queueNoticeRemail).mockRejectedValueOnce(new Error('network down'))
    render(<ActiveNoticesClient rows={[returnedRow(1)]} exportPath="/x" canEdit />)
    fireEvent.click(table().getByRole('button', { name: 'Queue re-mail for Guard 01' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(failedText('Action')))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeEnabled())

    vi.mocked(toast.error).mockClear()
    safeRefresh.mockClear()
    const signedOut = Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })
    vi.mocked(queueNoticeRemail).mockRejectedValueOnce(signedOut)
    fireEvent.click(table().getByRole('button', { name: 'Queue re-mail for Guard 01' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(table().getByRole('button', { name: 'Queue re-mail for Guard 01' })).toBeEnabled())
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('a bulk Queue re-mail whose server call rejects toasts, closes its confirm and re-reads the list once', async () => {
    // Some letters may have been queued before the response was lost: deleting the re-read leaves a stale Returned list still offering them.
    vi.mocked(toast.error).mockClear()
    safeRefresh.mockClear()
    vi.mocked(bulkQueueRemail).mockRejectedValueOnce(new Error('network down'))
    render(<ActiveNoticesClient rows={[returnedRow(1), returnedRow(2)]} exportPath="/x" canEdit initialFilter="returned" />)
    fireEvent.click(table().getByRole('checkbox', { name: "Select Guard 01's returned letter" }))
    fireEvent.click(screen.getByRole('button', { name: 'Queue re-mail (1)' }))
    fireEvent.click(await dialogBtn('Queue re-mail'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(failedText('Queue re-mail')))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(bulkQueueRemail).toHaveBeenCalledWith(['n1'])
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('side checks that could not be read show ONE warning naming them with Retry, and the list still shows', async () => {
    // Without it a repeat-AWOL or due-this-week flag silently disappears when its read fails.
    safeRefresh.mockClear()
    render(<ActiveNoticesClient rows={[row(1)]} exportPath="/x" canEdit sideChecksFailed={['earlier AWOL cases', 'who is due this week']} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent("Couldn't check: earlier AWOL cases, who is due this week. Those flags may be missing.")
    expect(table().getByText('Guard 01')).toBeInTheDocument()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('no side-check failure shows no warning; a search with no hits offers Clear filters, never the all-clear text', () => {
    // A filter-caused empty must not read as "no AWOL cases at all".
    render(<ActiveNoticesClient rows={[row(1)]} exportPath="/x" canEdit />)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } })
    expect(screen.getByText('No cases match your search.')).toBeInTheDocument()
    expect(screen.queryByText('No active AWOL cases.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(table().getByText('Guard 01')).toBeInTheDocument()
  })
})
