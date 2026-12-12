// The ledger's Accounting column: dates once set, one-click buttons only for editors on rows IDOF owns.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import IdofAccountingCell from '../IdofAccountingCell'
import IdofLedgerTable from '../IdofLedgerTable'
import { idofLine } from '@/lib/post-proposals/test-fixtures'
import type { IdofEntry } from '@/types/master-lists'
import type { PendingAugmentationGhostRow } from '@/lib/augmentation/pending-rows'

const mark = vi.hoisted(() => vi.fn())
vi.mock('../idofs/actions', () => ({ markIdofAccountingToday: mark }))
vi.mock('../idofs/IdofRowActions', () => ({ default: () => <span data-testid="row-actions" /> }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() }) // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const cell = (over: Partial<React.ComponentProps<typeof IdofAccountingCell>> = {}) =>
  render(
    <IdofAccountingCell
      detachmentId="det" idofId="idof" informedAt={null} confirmedAt={null}
      canEdit reportOwned={false} {...over}
    />,
  )

describe('IdofAccountingCell', () => {
  it('shows each date as MM-DD once set, with no button for it', () => {
    cell({ informedAt: '2026-10-05', confirmedAt: '2026-10-30' })
    expect(screen.getByText('Sent 10-05')).toBeTruthy()
    expect(screen.getByText('Acknowledged 10-30')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('the sent date title names who sent it when known; Acknowledged never does', () => {
    cell({ informedAt: '2026-10-05', informedBy: 'Maria Santos', confirmedAt: '2026-10-30' })
    expect(screen.getByText('Sent 10-05').getAttribute('title')).toBe('Sent to Accounting 2026-10-05 by Maria Santos')
    expect(screen.getByText('Acknowledged 10-30').getAttribute('title')).toBe('Acknowledged 2026-10-30')
  })

  it('the acknowledged date title names who at Accounting acknowledged it when recorded', () => {
    cell({ informedAt: '2026-10-05', confirmedAt: '2026-10-30', confirmedByName: 'Ana Reyes' })
    expect(screen.getByText('Acknowledged 10-30').getAttribute('title')).toBe('Acknowledged 2026-10-30 by Ana Reyes')
    expect(screen.getByText('Sent 10-05').getAttribute('title')).toBe('Sent 2026-10-05')
  })

  it('without a recorded name the acknowledged title keeps its plain text', () => {
    cell({ informedAt: '2026-10-05', confirmedAt: '2026-10-30', confirmedByName: null })
    expect(screen.getByText('Acknowledged 10-30').getAttribute('title')).toBe('Acknowledged 2026-10-30')
  })

  it('an editor can type an optional name beside "Acknowledged today"; it is sent only with that click', async () => {
    mark.mockResolvedValue({ ok: true, changed: ['accounting_confirmed_at', 'accounting_informed_at'], informed: '2026-10-30', confirmed: '2026-10-30', confirmedByName: 'Ana Reyes' })
    cell()
    const input = screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }) as HTMLInputElement
    expect(input.maxLength).toBe(120)
    await userEvent.type(input, '  Ana Reyes ')
    await userEvent.click(screen.getByRole('button', { name: 'Acknowledged today' }))
    expect(mark).toHaveBeenCalledWith('det', 'idof', 'confirmed', 'Ana Reyes')
    await waitFor(() => expect(screen.getByText('Acknowledged 10-30').getAttribute('title')).toBe('Acknowledged 2026-10-30 by Ana Reyes'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('Enter in the name box acknowledges too; "Sent today" never carries the name', async () => {
    mark.mockResolvedValue({ ok: true, changed: ['accounting_informed_at'], informed: '2026-10-30', confirmed: null })
    cell()
    await userEvent.type(screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }), 'Ana Reyes')
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    expect(mark).toHaveBeenLastCalledWith('det', 'idof', 'informed')
    // The name box stays disabled while the first mark is pending, and a disabled box drops the {Enter}: wait for it to settle.
    await waitFor(() => {
      expect(screen.getByText('Sent 10-30')).toBeTruthy()
      expect((screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }) as HTMLInputElement).disabled).toBe(false)
    })
    mark.mockResolvedValue({ ok: true, changed: ['accounting_confirmed_at'], informed: '2026-10-30', confirmed: '2026-10-30', confirmedByName: 'Ana Reyes' })
    await userEvent.type(screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }), '{Enter}')
    await waitFor(() => expect(mark).toHaveBeenLastCalledWith('det', 'idof', 'confirmed', 'Ana Reyes'))
  })

  it('no name box without edit rights, on a report-owned row, or once the date is set', () => {
    cell({ canEdit: false })
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
    cell({ reportOwned: true })
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
    cell({ confirmedAt: '2026-10-30' })
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('without a known name the sent title keeps its current text', () => {
    cell({ informedAt: '2026-10-05' })
    expect(screen.getByText('Sent 10-05').getAttribute('title')).toBe('Sent 2026-10-05')
  })

  it('shows a button only for the blank date', () => {
    cell({ informedAt: '2026-10-05' })
    expect(screen.getByText('Sent 10-05')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Acknowledged today' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sent today' })).toBeNull()
  })

  it('without edit rights shows dates only (blank ones as a dash)', () => {
    cell({ canEdit: false, informedAt: '2026-10-05' })
    expect(screen.getByText('Sent 10-05')).toBeTruthy()
    expect(screen.getByText('Acknowledged —')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('a report-owned row shows dates only even for an editor', () => {
    cell({ reportOwned: true })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('click calls the action, disables while pending, then shows the returned dates and a success toast', async () => {
    let release!: (v: unknown) => void
    mark.mockReturnValue(new Promise((r) => { release = r }))
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Acknowledged today' }))
    expect(mark).toHaveBeenCalledWith('det', 'idof', 'confirmed')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Acknowledged today' }) as HTMLButtonElement).disabled).toBe(true))
    release({ ok: true, changed: ['accounting_confirmed_at', 'accounting_informed_at'], informed: '2026-10-30', confirmed: '2026-10-30' })
    await waitFor(() => expect(screen.getByText('Acknowledged 10-30')).toBeTruthy())
    expect(screen.getByText('Sent 10-30')).toBeTruthy()
    expect(toast.success).toHaveBeenCalled()
  })

  it('"Sent today" paints the stamped name from the action result, without a refresh', async () => {
    mark.mockResolvedValue({ ok: true, changed: ['accounting_informed_at'], informed: '2026-10-30', confirmed: null, informedBy: 'Maria Santos' })
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(screen.getByText('Sent 10-30').getAttribute('title')).toBe('Sent to Accounting 2026-10-30 by Maria Santos'))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('an action result without a name keeps the plain sent title', async () => {
    mark.mockResolvedValue({ ok: true, changed: ['accounting_informed_at'], informed: '2026-10-30', confirmed: null })
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(screen.getByText('Sent 10-30').getAttribute('title')).toBe('Sent 2026-10-30'))
  })

  it('an {error} toasts it and shows the returned dates', async () => {
    mark.mockResolvedValue({ error: 'Nope', informed: null, confirmed: '2026-10-30' })
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nope'))
    expect(screen.getByText('Acknowledged 10-30')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sent today' })).toBeTruthy()
  })

  it('a rejected action shows fixed retry text and refreshes once', async () => {
    mark.mockRejectedValue(new Error('secret db text'))
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save the accounting date. Please try again."))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected action with the server unreachable: no refresh, the connection toast is shown, the fixed text stays; an {error} after it still refreshes once', async () => {
    ping.setReachable(false)
    mark.mockRejectedValueOnce(new Error('network'))
    cell()
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save the accounting date. Please try again."))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Sent today' }) as HTMLButtonElement).disabled).toBe(false))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the retry comes back with a returned error (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    mark.mockResolvedValueOnce({ error: 'Nope', informed: null, confirmed: null })
    await userEvent.click(screen.getByRole('button', { name: 'Sent today' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Nope'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

const row = (over: Record<string, unknown> = {}): IdofEntry =>
  ({ ...(idofLine({ ds: 1 }) as object), id: `r-${Math.random()}`, ...over }) as unknown as IdofEntry

const ghost: PendingAugmentationGhostRow = {
  id: 'g1', detachmentId: 'site', detachmentName: 'Site', reportDate: '2026-10-01', endDate: null, shift: 'day',
  guardsCount: 2, augmentingGuardName: null, reportKind: 'augmentation', reason: 'Event', tenantName: null,
}

describe('IdofLedgerTable - Accounting column', () => {
  const table = (props: Partial<React.ComponentProps<typeof IdofLedgerTable>>) =>
    render(<IdofLedgerTable rows={[]} detachmentId="site" detachmentName="Site" emptyText="Nothing here." {...props} />)

  it('adds an Accounting header before the sticky Action column and renders per-row cells by canEdit / report ownership', () => {
    table({
      canEdit: true,
      rows: [
        row({ id: 'own', accounting_informed_at: '2026-10-05' }),
        row({ id: 'rep', augmentation_report_id: 'rep-1' }),
      ],
    })
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers.indexOf('Accounting')).toBe(headers.length - 2)
    const [, ownRow, repRow] = screen.getAllByRole('row')
    expect(within(ownRow).getByText('Sent 10-05')).toBeTruthy()
    expect(within(ownRow).getByRole('button', { name: 'Acknowledged today' })).toBeTruthy()
    expect(within(repRow).queryByRole('button')).toBeNull()
  })

  it('passes each row embedded actor name into its Sent title', () => {
    table({ rows: [row({ id: 'n', accounting_informed_at: '2026-10-05', informed_by_profile: { full_name: 'Maria Santos' } }), row({ id: 'u', accounting_informed_at: '2026-10-06' })] })
    expect(screen.getByText('Sent 10-05').getAttribute('title')).toBe('Sent to Accounting 2026-10-05 by Maria Santos')
    expect(screen.getByText('Sent 10-06').getAttribute('title')).toBe('Sent 2026-10-06')
  })

  it('passes each row acknowledged-by name into its Acknowledged title', () => {
    table({ rows: [row({ id: 'n', accounting_confirmed_at: '2026-10-05', accounting_confirmed_by_name: 'Ana Reyes' }), row({ id: 'u', accounting_confirmed_at: '2026-10-06' })] })
    expect(screen.getByText('Acknowledged 10-05').getAttribute('title')).toBe('Acknowledged 2026-10-05 by Ana Reyes')
    expect(screen.getByText('Acknowledged 10-06').getAttribute('title')).toBe('Acknowledged 2026-10-06')
  })

  it('a name typed before "Sent today" survives the row refresh and goes with the next "Acknowledged today"', async () => {
    const props = { detachmentId: 'site', detachmentName: 'Site', emptyText: 'Nothing here.', canEdit: true }
    const { rerender } = render(<IdofLedgerTable {...props} rows={[row({ id: 'r1' })]} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }), 'Ana Reyes')
    // The server re-renders the row with the new sent date (revalidatePath), which remounts the keyed cell.
    rerender(<IdofLedgerTable {...props} rows={[row({ id: 'r1', accounting_informed_at: '2026-10-30' })]} />)
    expect(screen.getByText('Sent 10-30')).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Acknowledged by (optional)' }) as HTMLInputElement).value).toBe('Ana Reyes')
    mark.mockResolvedValue({ ok: true, changed: ['accounting_confirmed_at'], informed: '2026-10-30', confirmed: '2026-10-30', confirmedByName: 'Ana Reyes' })
    await userEvent.click(screen.getByRole('button', { name: 'Acknowledged today' }))
    expect(mark).toHaveBeenCalledWith('site', 'r1', 'confirmed', 'Ana Reyes')
  })

  it('the typed name belongs to its row: another row box stays empty', async () => {
    table({ canEdit: true, rows: [row({ id: 'a' }), row({ id: 'b' })] })
    const [first, second] = screen.getAllByRole('textbox', { name: 'Acknowledged by (optional)' }) as HTMLInputElement[]
    await userEvent.type(first, 'Ana')
    expect(first.value).toBe('Ana')
    expect(second.value).toBe('')
  })

  it('without canEdit no row has a button', () => {
    table({ rows: [row({ id: 'a' })] })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('empty and ghost-only tables span every column (18)', () => {
    const { container, unmount } = table({})
    expect(container.querySelector('td')?.getAttribute('colspan')).toBe('18')
    unmount()
    const g = table({ ghostRows: [ghost] })
    const cells = Array.from(g.container.querySelectorAll('tbody tr td'))
    const total = cells.reduce((n, c) => n + Number(c.getAttribute('colspan') ?? 1), 0)
    expect(total).toBe(18)
    expect(g.container.querySelectorAll('thead th').length).toBe(18)
  })

  it('an ended-lines table (no ghost rows, empty text blank) still renders its rows with the column', () => {
    table({ rows: [row({ id: 'e1', end_date: '2026-01-31', accounting_confirmed_at: '2026-02-01' })], emptyText: '' })
    expect(screen.getByText('Acknowledged 02-01')).toBeTruthy()
  })
})
