import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/awol-notices/resolved',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }))
const safeRefresh = vi.hoisted(() => vi.fn(async (_opts?: { startTransition?: (cb: () => unknown) => void }): Promise<string | void> => {}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => false }))
vi.mock('../../actions', () => ({
  setNoticeDelivery: vi.fn(async () => ({ ok: true })), uploadNoticeProof: vi.fn(), getNoticeProofUrl: vi.fn(), cancelNoticeRemail: vi.fn(async () => ({ ok: true })),
}))
vi.mock('../../batch/actions', () => ({ getSignedLetterUrl: vi.fn(async () => 'https://example.test/letter.pdf') }))
vi.mock('@/components/awol/FileDisciplineDialog', () => ({ default: ({ guardName }: { guardName: string }) => <div role="dialog">File case for {guardName}</div> }))
// Render the menu content inline: Radix opens it on pointer events jsdom does not synthesise.
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)

// jsdom has neither; the focus-row scroll effect calls both.
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia
Element.prototype.scrollIntoView ??= vi.fn()

import ResolvedNoticesClient, { type ResolvedRow, type ResolvedNoticeItem } from '../ResolvedNoticesClient'
import { setNoticeDelivery, cancelNoticeRemail } from '../../actions'
import { getSignedLetterUrl } from '../../batch/actions'

const notice = (id: string, over: Partial<ResolvedNoticeItem> = {}): ResolvedNoticeItem => ({
  id, sequence: 1, dateSent: '2026-09-01', deliveryStatus: 'mailed', returnedReason: null, returnedResolution: null, proofPath: null, pdfPath: 'letter.pdf', ...over,
})
const row = (n: number, over: Partial<ResolvedRow> = {}): ResolvedRow => ({
  id: `c${n}`, employeeId: `e${n}`, name: `Guard ${String(n).padStart(2, '0')}`, guardCode: `G${n}`, detachment: 'Alpha', outcome: 'returned',
  confirmedAt: null, lastDuty: '2026-08-30', closedAt: 'Sep 30, 2026', closingMovementLabel: null, closingMovementDate: null, rbtd: null,
  noticeItems: [notice(`n${n}`)], linkedIas: null, ...over,
})

// Lets the awaited save/probe chain finish and React commit it inside act(), so a 'stays locked' check runs after the state has settled, not after a wall-clock guess.
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

const listEl = (rows: ResolvedRow[], props: Partial<React.ComponentProps<typeof ResolvedNoticesClient>> = {}) => (
  <ResolvedNoticesClient
    rows={rows} total={rows.length} page={1} pageSize={50} pageSizeOptions={[25, 50, 100]} initialQ="" initialOutcome="" exportPath="/x" canEdit {...props}
  />
)
const renderList = (rows: ResolvedRow[], props: Partial<React.ComponentProps<typeof ResolvedNoticesClient>> = {}) => render(listEl(rows, props))
// ResponsiveTable renders the phone cards AND the table (CSS shows one), so every row control exists twice: query the table's copy.
const table = () => within(screen.getByRole('table'))

beforeEach(() => {
  vi.mocked(setNoticeDelivery).mockClear()
  vi.mocked(cancelNoticeRemail).mockClear()
  safeRefresh.mockClear()
})

describe('ResolvedNoticesClient dialogs', () => {
  it('opening Mark returned on row 2 mounts exactly one dialog, and it records row 2\'s notice', async () => {
    // One dialog per row would leave N copies mounted; a hoisted one bound to the wrong row would mark row 1's letter returned.
    renderList([row(1), row(2)])
    expect(screen.queryAllByRole('dialog')).toHaveLength(0)
    fireEvent.click(table().getAllByText('Mark returned…')[1])
    const open = screen.getAllByRole('dialog')
    expect(open).toHaveLength(1)
    fireEvent.change(within(open[0]).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open[0]).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(setNoticeDelivery).toHaveBeenCalledTimes(1))
    expect(setNoticeDelivery).toHaveBeenCalledWith({ noticeId: 'n2', status: 'returned', returnedReason: 'Unknown addressee' })
  })

  it('a slow save for row 1, answered after row 2\'s dialog was opened, leaves row 2\'s dialog and its typed reason open, and refreshes in place', async () => {
    // The shared dialog calls onOpenChange(false) once its awaited save returns; an unscoped close would discard the second guard's typed reason (#3376),
    // and a location.reload() after it would discard it in a real browser (jsdom does not navigate, so the reload is spied).
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    const slow = deferred<{ ok: true }>()
    vi.mocked(setNoticeDelivery).mockImplementationOnce(() => slow.promise as never)
    renderList([row(1), row(2)])
    fireEvent.click(table().getAllByText('Mark returned…')[0])
    const first = screen.getByRole('dialog')
    fireEvent.change(within(first).getByRole('textbox'), { target: { value: 'Moved out' } })
    fireEvent.click(within(first).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(setNoticeDelivery).toHaveBeenCalledTimes(1))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(table().getAllByText('Mark returned…')[1])
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'Second guard reason' } })
    slow.resolve({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    expect((within(screen.getByRole('dialog')).getByRole('textbox') as HTMLTextAreaElement).value).toBe('Second guard reason')
    expect(reload).not.toHaveBeenCalled()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})

describe('ResolvedNoticesClient main button', () => {
  it('"Mark delivered…" on a letter with no result asks first naming the guard; Cancel writes nothing, Confirm marks that row\'s notice and re-reads once', async () => {
    // A main button bound to the wrong row would mark Guard 01's letter; one that skips the box cannot be undone ("can't be changed back to mailed").
    renderList([row(1, { noticeItems: [notice('n1', { deliveryStatus: 'delivered' })] }), row(2)])
    fireEvent.click(table().getByRole('button', { name: 'Mark delivered… for Guard 02' }))
    expect(await dialog()).toHaveTextContent('Mark the 1st notice to Guard 02 delivered?')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(setNoticeDelivery).not.toHaveBeenCalled()

    fireEvent.click(table().getByRole('button', { name: 'Mark delivered… for Guard 02' }))
    fireEvent.click(await dialogBtn('Mark delivered'))
    await waitFor(() => expect(setNoticeDelivery).toHaveBeenCalledWith({ noticeId: 'n2', status: 'delivered' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('after a confirmed Mark delivered the row stays locked until the refreshed rows land, so the old action cannot be confirmed twice', async () => {
    // safeRefresh resolves once router.refresh() is issued; without the row transition the buttons came back with the old label while the re-read ran.
    const landed = deferred<void>()
    safeRefresh.mockImplementationOnce(async (opts) => { opts?.startTransition?.(() => landed.promise) })
    renderList([row(1)])
    fireEvent.click(table().getByRole('button', { name: 'Mark delivered… for Guard 01' }))
    fireEvent.click(await dialogBtn('Mark delivered'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled()
    landed.resolve()
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeEnabled())
  })

  it('"Letters sent" counts the letters actually sent, even when the case\'s sequence number was not advanced', () => {
    // A partial batch approval can stamp a 2nd letter as sent and fail to bump current_notice_sequence: the column used to show the sequence (1) beside two delivery lines.
    renderList([row(1, { noticeItems: [notice('n1a', { sequence: 1 }), notice('n1b', { sequence: 2 })] })])
    const cells = within(screen.getByRole('table')).getAllByRole('row')[1].querySelectorAll('td')
    expect(Array.from(cells).some((c) => c.textContent === '2')).toBe(true)
  })

  it('after a saved Mark returned the row stays locked until the refreshed rows land, so the stale "Mark delivered" cannot undo the return', async () => {
    // The dialog's refresh ran outside the row transition: Mark delivered stayed enabled during the re-read and would overwrite the returned mark.
    const landed = deferred<void>()
    safeRefresh.mockImplementationOnce(async (opts) => { opts?.startTransition?.(() => landed.promise) })
    renderList([row(1)])
    fireEvent.click(table().getByText('Mark returned…'))
    const open = screen.getByRole('dialog')
    fireEvent.change(within(open).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled())
    landed.resolve()
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeEnabled())
  })

  it('a saved Mark returned locks the row during the reachability probe too, before the refresh transition starts, so the stale "Mark delivered" cannot undo the return', async () => {
    // The real safeRefresh awaits its probe BEFORE calling the passed transition: a lock that only starts with that transition leaves the probe window open.
    const probe = deferred<void>()
    const landed = deferred<void>()
    safeRefresh.mockImplementationOnce(async (opts) => { await probe.promise; opts?.startTransition?.(() => landed.promise) })
    renderList([row(1)])
    fireEvent.click(table().getByText('Mark returned…'))
    const open = screen.getByRole('dialog')
    fireEvent.change(within(open).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled())
    probe.resolve()
    landed.resolve()
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeEnabled())
  })

  it('a saved Mark returned whose re-read finds the server unreachable keeps the stale row locked until fresh rows arrive', async () => {
    // Catches: the transition ending on 'unreachable' and the stale "Mark delivered" becoming clickable again, so it could overwrite the saved return.
    safeRefresh.mockImplementationOnce(async () => 'unreachable')
    const view = renderList([row(1)])
    fireEvent.click(table().getByText('Mark returned…'))
    const open = screen.getByRole('dialog')
    fireEvent.change(within(open).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled()
    view.rerender(listEl([row(1)])) // the refreshed rows land
    await waitFor(() => expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeEnabled())
  })

  it('a saved Mark returned whose probe is cancelled by another instance is re-run once, and its unreachable result keeps the stale row locked', async () => {
    // Catches: a 'cancelled' result (another instance reached the server meanwhile) ending the row transition with the stale "Mark delivered" clickable and nothing armed to refresh.
    safeRefresh.mockImplementationOnce(async () => 'cancelled').mockImplementationOnce(async () => 'unreachable')
    renderList([row(1)])
    fireEvent.click(table().getByText('Mark returned…'))
    const open = screen.getByRole('dialog')
    fireEvent.change(within(open).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(2))
    await settle()
    expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled()
  })

  it('two cancelled probes in a row still keep the stale row locked', async () => {
    // Catches: a second 'cancelled' (nothing refreshed, no retry armed) ending the transition with the stale "Mark delivered" clickable.
    safeRefresh.mockImplementationOnce(async () => 'cancelled').mockImplementationOnce(async () => 'cancelled')
    renderList([row(1)])
    fireEvent.click(table().getByText('Mark returned…'))
    const open = screen.getByRole('dialog')
    fireEvent.change(within(open).getByRole('textbox'), { target: { value: 'Unknown addressee' } })
    fireEvent.click(within(open).getByRole('button', { name: /^Mark returned/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(2))
    await settle()
    expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled()
  })

  it('a failed letter lookup followed by an unreachable re-read does not lock the row actions (it wrote nothing)', async () => {
    // Catches: a read-only "View letter" rejection disabling every row action behind a banner, though no row on screen can be stale.
    vi.mocked(getSignedLetterUrl).mockRejectedValueOnce(new Error('network down'))
    safeRefresh.mockImplementationOnce(async () => 'unreachable')
    renderList([row(1, { noticeItems: [notice('n1', { deliveryStatus: 'delivered' })] })])
    fireEvent.click(table().getByRole('button', { name: 'View letter for Guard 01' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(table().getByRole('button', { name: 'View letter for Guard 01' })).toBeEnabled()
  })

  it('a rejected row action whose recovery re-read finds the server unreachable keeps the stale row locked, with a visible Retry', async () => {
    // Catches: the response lost after the server committed, the recovery probe unreachable, and the stale row's old action clickable again with nothing on screen saying why.
    vi.mocked(setNoticeDelivery).mockRejectedValueOnce(new Error('network down'))
    safeRefresh.mockImplementationOnce(async () => 'unreachable')
    renderList([row(1)])
    fireEvent.click(table().getByRole('button', { name: 'Mark delivered… for Guard 01' }))
    fireEvent.click(await dialogBtn('Mark delivered'))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(table().getByRole('button', { name: 'Mark delivered… for Guard 01' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(2))
  })

  it('the ladder moves on: a delivered letter on a permanent case with no discipline case offers "File discipline case…", else "View letter"', () => {
    renderList([
      row(1, { outcome: 'permanent', noticeItems: [notice('n1', { deliveryStatus: 'delivered' })] }),
      row(2, { outcome: 'returned', noticeItems: [notice('n2', { deliveryStatus: 'delivered' })] }),
    ])
    expect(table().getByRole('button', { name: 'File discipline case… for Guard 01' })).toBeInTheDocument()
    expect(table().getByRole('button', { name: 'View letter for Guard 02' })).toBeInTheDocument()
  })

  it('a view-only admin gets "View letter" and no write step anywhere', () => {
    // Every action behind the write steps refuses a viewer; offering them is a dead end.
    renderList([row(1), row(2, { outcome: 'permanent' })], { canEdit: false })
    expect(table().getAllByRole('button', { name: /^View letter for/ })).toHaveLength(2)
    expect(screen.queryByText(/Mark delivered|Mark returned|File discipline case|Upload delivery proof|Cancel queued re-mail/)).toBeNull()
    expect(screen.getAllByText('Copy case link').length).toBeGreaterThan(0)
  })

  it('"Cancel queued re-mail…" asks first; Keep it queued calls nothing, Confirm cancels that notice', async () => {
    // It used to fire on click; cancelling a queued re-mail of a returned letter is not undone by a second click.
    renderList([row(1, { noticeItems: [notice('n1', { deliveryStatus: 'returned', returnedResolution: 'remail_queued' })] })])
    fireEvent.click(table().getByText('Cancel queued re-mail…'))
    fireEvent.click(await dialogBtn('Keep it queued'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(cancelNoticeRemail).not.toHaveBeenCalled()
    fireEvent.click(table().getByText('Cancel queued re-mail…'))
    fireEvent.click(await dialogBtn('Cancel re-mail'))
    await waitFor(() => expect(cancelNoticeRemail).toHaveBeenCalledWith('n1'))
  })
})

describe('ResolvedNoticesClient side checks and cap', () => {
  it('a failed discipline check names it with Retry, the list still shows, and "File discipline case…" is not offered', () => {
    // The action is duplicate-safe, but offering it for a case whose link could not be read would mislead.
    renderList([row(1, { outcome: 'permanent', noticeItems: [notice('n1', { deliveryStatus: 'delivered' })] })], { sideChecksFailed: ['discipline cases'] })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent("Couldn't check: discipline cases. Those flags may be missing.")
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(table().getByText('Guard 01')).toBeInTheDocument()
    expect(screen.queryAllByText('File discipline case…')).toHaveLength(0)
    expect(table().getByRole('button', { name: 'View letter for Guard 01' })).toBeInTheDocument()
  })
})
