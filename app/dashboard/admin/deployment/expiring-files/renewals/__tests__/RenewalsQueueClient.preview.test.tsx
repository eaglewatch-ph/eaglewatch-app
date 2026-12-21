import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

// The renewals queue opens its scan in the shared ScanPreviewDialog: the correction fields and Approve / Reject still ride in the
// dialog (actions slot) and Download still asks for a download URL carrying the file name.
const h = vi.hoisted(() => ({
  signed: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, data: { url: 'https://signed.example/scan.pdf' } })),
  approve: vi.fn(async (..._a: unknown[]) => ({ ok: true, outcome: 'approved' })),
  open: vi.fn(),
  detail: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({
    ok: true,
    data: { mode: 'proposal', state: 'pending', changedSinceUpload: false,
      proposed: { street: 'New Sample Ave', barangay: null, city: 'Sample City', province: null },
      onFile: { street: 'Old Sample St', barangay: null, city: 'Sample City', province: null } },
  })),
  bulk: vi.fn(async (..._a: unknown[]) => ({ ok: true, approved: 1, alreadyCurrent: 0, failed: [], needSingleApproval: 0 })),
}))
const defaultDetail = h.detail.getMockImplementation()!

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ hrefWith: () => '?', readParams: () => new URLSearchParams(), writeParams: vi.fn() }) }))
vi.mock('@/lib/employees/documents', () => ({ getDocumentSignedUrl: h.signed }))
vi.mock('../actions', () => ({
  approveRenewal: h.approve, rejectRenewal: vi.fn(), bulkApproveRenewals: h.bulk, reopenRenewal: vi.fn(),
}))
// The city picker is a managed combobox (its own tests); here it is a plain input so a typed address can be entered, plus a button that flips its busy flag
// (a city add in flight) and a capture of its latest onChange (an add that answers late).
const city = vi.hoisted(() => ({ onChange: null as null | ((v: string) => void) }))
vi.mock('@/components/managed-combobox/OptionListCombobox', () => ({
  default: (p: { id?: string; value: string; onChange: (v: string) => void; canAdd?: boolean; canManage?: boolean; onBusyChange?: (b: boolean) => void }) => {
    city.onChange = p.onChange
    return (
      <>
        <input id={p.id} aria-label="City" value={p.value} data-can-add={String(p.canAdd)} data-can-manage={String(p.canManage)} onChange={(e) => p.onChange(e.target.value)} />
        <button type="button" onClick={() => p.onBusyChange?.(true)}>city add starts</button>
        <button type="button" onClick={() => p.onBusyChange?.(false)}>city add ends</button>
      </>
    )
  },
}))

vi.mock('../address-actions', () => ({
  loadRenewalAddressDetail: h.detail,
  decideRenewalAddress: vi.fn(),
}))

import RenewalsQueueClient from '../RenewalsQueueClient'
import RenewalAddressFields, { type AddressReviewState } from '../RenewalAddressFields'
import {
  ADDRESS_CHANGED, ADDRESS_MATCHES_LABEL, ADDRESS_NONE_ON_FILE, ADDRESS_BULK_CHECK_LABEL, SCAN_LOAD_FAILED_TEXT, approverCheckLabel,
} from '@/lib/doc201/renewal-address'
import { SCAN_UNAVAILABLE_TEXT } from '../RenewalAddressFields'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { stubScanFetch, type ScanFetchKind } from '@/components/doc201/__tests__/scan-fetch'

const pendingRow = {
  id: 's1', guardName: 'Synthetic Guard', guardCode: 'G-1', employeeId: 'emp-1', detachmentName: 'Det A',
  docLabel: 'Medical Certificate', docKey: 'medical_cert', oldExpiry: '2026-01-01', proposedExpiry: '2028-01-01', approvedExpiry: null,
  issueDate: null, documentNumber: 'N-1', filePath: 'emp-1/nbi/scan.pdf', fileName: 'nbi-scan.pdf', mimeType: 'application/pdf',
  submittedAt: '2026-11-01T01:00:00Z', submittedByName: 'Sup', status: 'pending', rejectedReason: null, decidedAt: null, decidedByName: null,
  selfSubmitted: false, dateWarning: null, lapsedBeforeReview: false, hardCopyPromisedBy: null, hardCopyPromiseKind: null,
  hardCopyCollectedOn: null, hardCopyPromiserRole: null, address: null, rev: 1,
}
const nbiRow = { ...pendingRow, docLabel: 'NBI Clearance', docKey: 'nbi_clearance' }
const differentRow = { ...nbiRow, address: { check: 'different', decision: null, waiting: false, changedSinceUpload: false } }

// Approve, Edit and Reject live in the row's "Action ···" menu (its main button is Review): open it and pick one once it is enabled.
async function menuItem(name: string, which = 0) {
  fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for / })[which], { key: 'Enter' })
  const item = await screen.findByRole('menuitem', { name })
  await waitFor(() => expect(item.getAttribute('aria-disabled')).not.toBe('true'))
  fireEvent.click(item)
}

const mount = (canEdit = true, row: unknown = pendingRow) => render(
  <RenewalsQueueClient
    pending={[row as never]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
    decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit={canEdit} nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
  />,
)

beforeEach(async () => {
  h.signed.mockClear(); h.open.mockClear(); h.approve.mockClear(); h.bulk.mockClear()
  h.detail.mockReset(); h.detail.mockImplementation(defaultDetail)
  vi.stubGlobal('open', h.open)
  await stubScanFetch('ok')
})

describe('renewals queue scan preview (shared ScanPreviewDialog)', () => {
  it('View opens the dialog with the file, its Open / Download / Close buttons and the correction fields + Approve / Reject', async () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    expect(h.signed).toHaveBeenCalledWith('emp-1', 'emp-1/nbi/scan.pdf')
    expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/) // the verified bytes
    expect(screen.getByRole('link', { name: 'Open in new tab' }).getAttribute('href')).toBe('https://signed.example/scan.pdf')
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy()
    expect(screen.getAllByDisplayValue('2028-01-01').length).toBeGreaterThan(0) // the correction field seeded with the proposed expiry
  })

  it('the dialog Download still passes the file name to getDocumentSignedUrl', async () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    h.signed.mockClear()
    // The row's own Download buttons sit behind the modal (aria-hidden); the dialog's is the one inside role=dialog.
    const dialog = screen.getByRole('dialog')
    fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Download')!)
    await waitFor(() => expect(h.signed).toHaveBeenCalledWith('emp-1', 'emp-1/nbi/scan.pdf', { download: 'nbi-scan.pdf' }))
    await waitFor(() => expect(h.open).toHaveBeenCalledWith('https://signed.example/scan.pdf', '_blank', 'noopener,noreferrer'))
  })

  it('a viewer who cannot edit gets the preview without the Approve / Reject footer', async () => {
    mount(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
  })

  it('Approve in the dialog closes it and approves with the (seeded) expiry', async () => {
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith({ submissionId: 's1', expectedRev: 1 }))
    expect(screen.queryByTitle('nbi-scan.pdf')).toBeNull()
  })
})

describe('a renewal that proposes a different address', () => {
  it('one-click Approve opens the Edit dialog instead, and approving needs a choice (keep-old sends only the choice; apply needs the opened scan first)', async () => {
    mount(true, differentRow)
    await menuItem('Approve')
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    expect(h.approve).not.toHaveBeenCalled() // the one-click Approve could not decide the address
    const approve = () => screen.getByRole('button', { name: 'Approve with these' }) as HTMLButtonElement
    expect(approve().disabled).toBe(true)
    // applying: the tick is disabled until THIS submission's scan has been opened, so Approve stays disabled
    fireEvent.click(screen.getByLabelText('Approve with the new address'))
    expect((screen.getByLabelText('The scan shows this address') as HTMLInputElement).disabled).toBe(true)
    expect(approve().disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Approve, keep the old address'))
    expect(approve().disabled).toBe(false)
    fireEvent.click(approve())
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 's1', address: { decision: 'kept_old' } })))
  })
})

describe('address review: stale state after another approval or another editor', () => {
  it('"Approve & next" keeps the NEXT guard\'s address review when the first approval answers late (it must not be wiped, leaving Approve disabled with no fields)', async () => {
    let finish: (v: unknown) => void = () => {}
    h.approve.mockImplementationOnce(() => new Promise((res) => { finish = res }) as never)
    const rowA = { ...differentRow, lapsedBeforeReview: true }
    const rowB = { ...differentRow, id: 's2', guardName: 'Second Guard', lapsedBeforeReview: true }
    render(
      <RenewalsQueueClient pending={[rowA as never, rowB as never]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Review the 2 renewals that already expired/ }))
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    fireEvent.click(screen.getByLabelText('Approve, keep the old address'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve & next' }))
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(2)) // the walk opened the second row
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    finish({ ok: true, outcome: 'approved' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByTestId('renewal-address-review')).toBeTruthy()
  })

  it('after an "address changed" refusal the detail is reloaded and the choice is reset (a retry would otherwise resend the stale on-file baseline)', async () => {
    h.approve.mockResolvedValueOnce({ error: ADDRESS_CHANGED } as never)
    mount(true, differentRow)
    await menuItem('Approve')
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    fireEvent.click(screen.getByLabelText('Approve, keep the old address'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve with these' }))
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()) // the dialog has closed: the row's own Approve is reachable again
    // the first approval's transition must have settled (the menu's Approve is disabled while it runs): menuItem waits for it
    await menuItem('Approve')
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy(), { timeout: 4000 })
    expect((screen.getByLabelText('Approve, keep the old address') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Approve with these' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('the History list while the addresses-to-check read failed', () => {
  it('keeps the way back to History and does not claim "No addresses to check" next to the load-failure alert', () => {
    render(
      <RenewalsQueueClient pending={[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
        waitingCount={null} waitingMode historyLoadFailed />,
    )
    expect(screen.getByRole('button', { name: 'Show all history' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the addresses to check")
    expect(screen.queryByText('No addresses to check.')).toBeNull()
  })
})

describe('RenewalAddressFields', () => {
  const state = (over: Partial<AddressReviewState> = {}): AddressReviewState => ({
    submissionId: 's1', reviewToken: 1, choice: 'applied', scan: 'opened', scanChecked: true, matchTick: false,
    value: { street: 'New Sample Ave', barangay: '', city: '', province: '' },
    detail: { status: 'ready', data: { mode: 'proposal', state: 'pending', changedSinceUpload: false,
      proposed: { street: 'New Sample Ave', barangay: null, city: 'Unlisted Town', province: null },
      onFile: { street: 'Old Sample St', barangay: null, city: 'Sample City', province: null } } },
    ...over,
  })
  const fields = (st: AddressReviewState, cityDegraded: boolean, onChange = vi.fn()) => render(
    <RenewalAddressFields idPrefix="t" state={st} onChange={onChange} onRetry={vi.fn()} cityOptions={[]} cityDegraded={cityDegraded}
      applyLabel="Apply" keepLabel="Keep" />,
  )

  it('editing any address line drops the scan tick (it must not vouch for a value typed after it)', () => {
    const onChange = vi.fn()
    fields(state(), false, onChange)
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'Other Ave' } })
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ scanChecked: false }), 1)
  })

  it('check mode: typing drops the match tick and ticking clears what was typed (a tick and a typed address are never sent together)', () => {
    const onChange = vi.fn()
    const st = state({
      choice: null, matchTick: true,
      detail: { status: 'ready', data: { mode: 'check', state: 'pending', changedSinceUpload: false,
        proposed: { street: null, barangay: null, city: null, province: null }, onFile: { street: 'Old Sample St', barangay: null, city: 'Sample City', province: null } } },
    })
    fields(st, false, onChange)
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'Other Ave' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ matchTick: false }), 1)
    fireEvent.click(screen.getByLabelText(ADDRESS_MATCHES_LABEL)) // unticks
    expect(onChange).toHaveBeenLastCalledWith({ matchTick: false }, 1)
  })

  it('shows the city the uploader typed when it is not listed, and a different sentence (no "not in the list" claim) when the list failed to load', () => {
    const { unmount } = fields(state(), false)
    expect(screen.getByText(/Unlisted Town.*not in the city list/)).toBeTruthy()
    unmount()
    fields(state(), true)
    expect(screen.getByText(/city list could not be loaded.*Unlisted Town/)).toBeTruthy()
    expect(screen.queryByText(/not in the city list/)).toBeNull()
  })

  // Catches: the picker hard-wired to "no adding", so an approver who may add cities cannot record an unlisted printed city and the review stays blocked.
  it('the city picker offers adding only when the approver may add a city, and never renaming or deleting', () => {
    const { unmount } = fields(state(), false)
    expect(screen.getByLabelText('City').dataset.canAdd).toBe('false')
    unmount()
    render(<RenewalAddressFields idPrefix="t" state={state()} onChange={vi.fn()} onRetry={vi.fn()} cityOptions={[]} cityDegraded={false}
      canAddCity applyLabel="Apply" keepLabel="Keep" />)
    expect(screen.getByLabelText('City').dataset.canAdd).toBe('true')
    expect(screen.getByLabelText('City').dataset.canManage).toBe('false')
  })
})

// ── F5: the approver's own address check ─────────────────────────────────────────────────────────────────────────────────────────────────────
const ON_FILE = { street: 'Old Sample St', barangay: null, city: 'Sample City', province: null }
const NONE = { street: null, barangay: null, city: null, province: null }
const checkDetail = (onFile: typeof ON_FILE | typeof NONE = ON_FILE) => async () => ({
  ok: true, data: { mode: 'check', state: 'pending', changedSinceUpload: false, proposed: NONE, onFile },
})
const mountRows = (rows: unknown[], extra: Record<string, unknown> = {}) => render(
  <RenewalsQueueClient
    pending={rows as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
    decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" {...extra}
  />,
)
const tick = () => screen.getByLabelText(ADDRESS_MATCHES_LABEL) as HTMLInputElement
const viewFirst = () => fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
const approveInDialog = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement

describe('approver address check: the approve window', () => {
  it('one-click Approve on an address document opens the window and sends nothing; the tick waits for the verified scan; Approve then sends the match with the on-file baseline', async () => {
    h.detail.mockImplementation(checkDetail())
    mountRows([nbiRow])
    await menuItem('Approve')
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    expect(h.approve).not.toHaveBeenCalled() // an approval with no address check would be refused by the server anyway
    expect(tick().disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Approve with these' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0]) // the Edit dialog hands off to the preview
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    await waitFor(() => expect(tick().disabled).toBe(false))
    expect(h.detail).toHaveBeenCalledTimes(1) // the hand-off kept the review: no second load
    expect(approveInDialog().disabled).toBe(true)
    fireEvent.click(tick())
    expect(approveInDialog().disabled).toBe(false)
    fireEvent.click(approveInDialog())
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({
      submissionId: 's1', addressCheck: { kind: 'matches', expected: ON_FILE, scanChecked: true },
    })))
  })

  // Catches: an address document's check needs the scan opened, which closes Edit, so the preview's Approve is the only way to
  // approve a lapsed address row. If it ended the walk, every NBI / barangay / police row would drop the admin back at the table
  // and leave a stale queue that mislabels the next Edit "expired renewal N of M".
  it('lapsed-row walk: Approve from the scan preview opens the next lapsed row; closing the preview stops the walk', async () => {
    h.detail.mockImplementation(checkDetail())
    const rowA = { ...nbiRow, lapsedBeforeReview: true }
    const rowB = { ...nbiRow, id: 's2', guardName: 'Second Guard', lapsedBeforeReview: true }
    mountRows([rowA, rowB])
    fireEvent.click(screen.getByRole('button', { name: /Review the 2 renewals that already expired/ }))
    await waitFor(() => expect(screen.getByText(/expired renewal 1 of 2/)).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    await waitFor(() => expect(tick().disabled).toBe(false))
    fireEvent.click(tick())
    fireEvent.click(approveInDialog())
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 's1' })))
    await waitFor(() => expect(screen.getByText(/expired renewal 2 of 2/)).toBeTruthy())
    expect(within(screen.getByRole('dialog')).getByText(/Second Guard/)).toBeTruthy()
    // second row: open its scan, then close the preview for real — the walk is over, so a later Edit has no "expired renewal" label
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await menuItem('Edit')
    await waitFor(() => expect(screen.getByText('Edit before approving')).toBeTruthy())
    expect(screen.queryByText(/expired renewal \d+ of/)).toBeNull()
  })

  // Catches: the first row's approval answering AFTER the walk opened the next row, then wiping the next row's held expiry / number, so
  // opening its scan puts the submitted values back over what the reviewer typed.
  it("approving from the preview keeps the next row's edits when its scan is reopened", async () => {
    h.detail.mockImplementation(checkDetail())
    let finish: (v: unknown) => void = () => {}
    h.approve.mockImplementationOnce(() => new Promise((res) => { finish = res }) as never)
    const rowA = { ...nbiRow, lapsedBeforeReview: true }
    const rowB = { ...nbiRow, id: 's2', guardName: 'Second Guard', documentNumber: 'N-2', lapsedBeforeReview: true }
    mountRows([rowA, rowB])
    fireEvent.click(screen.getByRole('button', { name: /Review the 2 renewals that already expired/ }))
    await waitFor(() => expect(screen.getByText(/expired renewal 1 of 2/)).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0])
    await waitFor(() => expect(tick().disabled).toBe(false))
    fireEvent.click(tick())
    fireEvent.click(approveInDialog())
    await waitFor(() => expect(screen.getByText(/expired renewal 2 of 2/)).toBeTruthy())
    finish({ ok: true, outcome: 'approved' }) // the first approval answers late
    await waitFor(() => expect(screen.getByText(/Approved — /)).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Document no.'), { target: { value: 'N-2-CORRECTED' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    expect((screen.getByLabelText('Document no.') as HTMLInputElement).value).toBe('N-2-CORRECTED')
  })

  it('an image scan that fails to load keeps the tick disabled and says the scan is unavailable', async () => {
    h.detail.mockImplementation(checkDetail())
    mountRows([{ ...nbiRow, mimeType: 'image/png', fileName: 'scan.png' }])
    viewFirst()
    await waitFor(() => expect(screen.getByAltText('scan.png')).toBeTruthy())
    await waitFor(() => expect(tick()).toBeTruthy())
    expect(tick().disabled).toBe(true) // a signed URL alone is not a scan on screen
    fireEvent.error(screen.getByAltText('scan.png'))
    await waitFor(() => expect(screen.getByText(SCAN_UNAVAILABLE_TEXT)).toBeTruthy())
    expect(screen.getByText(SCAN_LOAD_FAILED_TEXT)).toBeTruthy()
    expect(tick().disabled).toBe(true)
    expect(approveInDialog().disabled).toBe(true)
  })

  it('an image scan that loads enables the tick', async () => {
    h.detail.mockImplementation(checkDetail())
    mountRows([{ ...nbiRow, mimeType: 'image/png', fileName: 'scan.png' }])
    viewFirst()
    await waitFor(() => expect(screen.getByAltText('scan.png')).toBeTruthy())
    await waitFor(() => expect(tick()).toBeTruthy())
    fireEvent.load(screen.getByAltText('scan.png'))
    await waitFor(() => expect(tick().disabled).toBe(false))
  })

  it.each([
    ['PDF: an expired signed URL (403) keeps the tick disabled', 'expired'],
    ['PDF: a 200 HTML error page keeps the tick disabled (an iframe load event would call it success)', 'html'],
    ['PDF: unreadable bytes keep the tick disabled', 'unreadable'],
  ] as [string, ScanFetchKind][])('%s', async (_n, kind) => {
    await stubScanFetch(kind)
    h.detail.mockImplementation(checkDetail())
    mountRows([nbiRow])
    viewFirst()
    await waitFor(() => expect(screen.getByText(SCAN_LOAD_FAILED_TEXT)).toBeTruthy())
    expect(screen.getByText(SCAN_UNAVAILABLE_TEXT)).toBeTruthy()
    expect(tick().disabled).toBe(true)
    expect(approveInDialog().disabled).toBe(true)
    expect(h.approve).not.toHaveBeenCalled()
  })

  it('PDF: a valid PDF enables the tick and the frame shows a blob URL', async () => {
    h.detail.mockImplementation(checkDetail())
    mountRows([nbiRow])
    viewFirst()
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    await waitFor(() => expect(tick().disabled).toBe(false))
  })

  // Catches: the add-a-city permission dropped between the queue and the check-mode address fields (the unlisted-city block returns for approvers who may add).
  it('the queue hands the add-a-city permission to the address fields in the approve window', async () => {
    h.detail.mockImplementation(checkDetail(NONE))
    mountRows([nbiRow], { canAddCity: true })
    viewFirst()
    await waitFor(() => expect(screen.getByLabelText('City').dataset.canAdd).toBe('true'))
  })

  it('nothing on file disables the tick (with the reason); a typed address sends kind: corrected with that baseline', async () => {
    h.detail.mockImplementation(checkDetail(NONE))
    mountRows([nbiRow])
    viewFirst()
    await waitFor(() => expect(screen.getByText(ADDRESS_NONE_ON_FILE)).toBeTruthy())
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    expect(tick().disabled).toBe(true) // a "matches" with nothing to match would be refused
    expect(approveInDialog().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'Typed Ave' } })
    expect(approveInDialog().disabled).toBe(true) // the city is required
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Typed City' } })
    await waitFor(() => expect(approveInDialog().disabled).toBe(false))
    fireEvent.click(approveInDialog())
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({
      addressCheck: { kind: 'corrected', value: { street: 'Typed Ave', barangay: '', city: 'Typed City', province: '' }, expected: NONE, scanChecked: true },
    })))
  })

  // Catches: Approve still enabled while a city add is saving, so the previous city (with its scan tick) is sent before the new one lands.
  it('Approve waits while the city picker is saving a new city', async () => {
    h.detail.mockImplementation(checkDetail(NONE))
    mountRows([nbiRow], { canAddCity: true })
    viewFirst()
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Typed City' } })
    await waitFor(() => expect(approveInDialog().disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'city add starts' }))
    expect(approveInDialog().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'city add ends' }))
    expect(approveInDialog().disabled).toBe(false)
  })

  // Catches: a city add that answers after the reviewer moved to another guard copying the first guard's street / city into the second guard's review.
  it('a late city-add answer from a dismissed review never touches the review now open', async () => {
    h.detail.mockImplementation(checkDetail(NONE))
    const rowB = { ...nbiRow, id: 's2', guardName: 'Second Guard' }
    mountRows([nbiRow, rowB], { canAddCity: true })
    viewFirst()
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'A Street' } })
    const lateAnswerOfA = city.onChange!
    fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for /, hidden: true })[1], { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit', hidden: true }))
    await waitFor(() => expect(h.detail).toHaveBeenLastCalledWith({ submissionId: 's2' }))
    await waitFor(() => expect((screen.getByLabelText('House no. / Street') as HTMLInputElement).value).toBe(''))
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'B Street' } })
    await act(async () => lateAnswerOfA('Late City'))
    expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('House no. / Street') as HTMLInputElement).value).toBe('B Street')
    // The same guard reopened after a cancel is a NEW review with the same submission id: A's first answer must not land on it either.
    fireEvent.click(screen.getAllByRole('button', { name: 'Close preview', hidden: true })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    viewFirst()
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Chosen City' } })
    await act(async () => lateAnswerOfA('Late City'))
    expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('Chosen City')
  })

  it('opening row B drops row A\'s tick (a tick never carries over to the next guard)', async () => {
    h.detail.mockImplementation(checkDetail())
    const rowB = { ...nbiRow, id: 's2', guardName: 'Second Guard' }
    mountRows([nbiRow, rowB])
    viewFirst()
    await waitFor(() => expect(tick().disabled).toBe(false))
    fireEvent.click(tick())
    expect(tick().checked).toBe(true)
    // The preview is modal, but the review state is the point here: open B's Edit behind it, then come back to A.
    // Row B's Edit is in its "Action ···" menu (the phone card's trigger is second: A's card, B's card, then the table rows).
    fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for /, hidden: true })[1], { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit', hidden: true }))
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(2))
    expect(h.detail).toHaveBeenLastCalledWith({ submissionId: 's2' })
    await waitFor(() => expect(screen.getAllByLabelText(ADDRESS_MATCHES_LABEL)).toHaveLength(1)) // A's footer no longer carries a review: only B's window
    expect((screen.getByLabelText(ADDRESS_MATCHES_LABEL) as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'Close preview', hidden: true })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    viewFirst()
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf').getAttribute('src')).toMatch(/^blob:/))
    expect(tick().checked).toBe(false)
  })

  it('closing the preview for real and reopening the same row starts with the tick off', async () => {
    h.detail.mockImplementation(checkDetail())
    mountRows([nbiRow])
    viewFirst()
    await waitFor(() => expect(tick().disabled).toBe(false))
    fireEvent.click(tick())
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    viewFirst()
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(tick().disabled).toBe(false))
    expect(tick().checked).toBe(false)
  })

  it('cancelling the Edit dialog drops a typed address and the tick', async () => {
    h.detail.mockImplementation(checkDetail(NONE))
    mountRows([nbiRow])
    await menuItem('Approve')
    await waitFor(() => expect(screen.getByTestId('renewal-address-review')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('House no. / Street'), { target: { value: 'Typed Ave' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await menuItem('Approve')
    await waitFor(() => expect(h.detail).toHaveBeenCalledTimes(2))
    await waitFor(() => expect((screen.getByLabelText('House no. / Street') as HTMLInputElement).value).toBe(''))
  })
})

describe('approver address check: bulk', () => {
  const rowA = { ...nbiRow, id: 's1', guardName: 'Alpha Guard', addressStamp: 'stamp-s1' }
  const rowB = { ...nbiRow, id: 's2', guardName: 'Bravo Guard', addressStamp: 'stamp-s2' }
  const rowC = { ...pendingRow, id: 's3', guardName: 'Charlie Guard' } // not an address document
  const pick = (name: string) => fireEvent.click(screen.getAllByRole('checkbox', { name })[0])
  const approveSelected = () => screen.getByRole('button', { name: 'Approve selected' }) as HTMLButtonElement

  it('the box shows only for a selection with an address document; Approve selected waits for it and then sends addressCheckedFor with each row\'s page-load stamp', async () => {
    mountRows([rowA, rowC])
    pick('Select Charlie Guard Medical Certificate')
    expect(screen.queryByLabelText(ADDRESS_BULK_CHECK_LABEL)).toBeNull()
    expect(approveSelected().disabled).toBe(false)
    pick('Select Charlie Guard Medical Certificate')
    pick('Select Alpha Guard NBI Clearance')
    expect(approveSelected().disabled).toBe(true)
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL))
    expect(approveSelected().disabled).toBe(false)
    fireEvent.click(approveSelected())
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s1'], expectedRevs: [{ id: 's1', rev: 1 }], addressCheckedFor: [{ id: 's1', stamp: 'stamp-s1' }] }))
  })

  // Catches: a refresh between the tick and Approve that brings a new stamp for a selected row (HR edited the address meanwhile) and still
  // sends it as confirmed, so the reviewer's "I checked" would vouch for an address they never saw.
  it("a refresh between the tick and Approve that changes a selected row's stamp does not send the new stamp as confirmed", async () => {
    const ui = (rows: unknown[]) => (
      <RenewalsQueueClient pending={rows as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />
    )
    const { rerender } = render(ui([rowA]))
    pick('Select Alpha Guard NBI Clearance')
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL))
    expect(approveSelected().disabled).toBe(false)
    rerender(ui([{ ...rowA, addressStamp: 'stamp-s1-edited' }])) // a refresh: same row, the address on file changed
    expect((screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL) as HTMLInputElement).checked).toBe(false)
    expect(approveSelected().disabled).toBe(true)
    expect(h.bulk).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL)) // ticking again confirms what is on screen now
    fireEvent.click(approveSelected())
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s1'], expectedRevs: [{ id: 's1', rev: 1 }], addressCheckedFor: [{ id: 's1', stamp: 'stamp-s1-edited' }] }))
  })

  // Catches: a row ticked at revision 1 that another reviewer rejected and reopened (revision 3) before a refresh stays ticked, and Approve selected
  // then sends the refreshed revision, approving a submission the reviewer never looked at.
  it('a row ticked at one revision is no longer selected, and not sent, once a refresh shows a newer revision', () => {
    const ui = (rows: unknown[]) => (
      <RenewalsQueueClient pending={rows as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />
    )
    const { rerender } = render(ui([rowC]))
    pick('Select Charlie Guard Medical Certificate')
    expect(screen.getByText('1 selected')).toBeTruthy()
    rerender(ui([{ ...rowC, rev: 3 }])) // a refresh: same row, the revision moved
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Approve selected' })).toBeNull()
    expect(h.bulk).not.toHaveBeenCalled()
  })

  // Catches: after a refresh moves a ticked row's revision, its box shows unticked but the saved entry is still there, so the first click deleted
  // it instead of ticking: the reviewer had to click twice to select the row again.
  it('a row whose tick went stale on a refresh is selected again by one click', async () => {
    const ui = (rows: unknown[]) => (
      <RenewalsQueueClient pending={rows as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />
    )
    const { rerender } = render(ui([rowC]))
    pick('Select Charlie Guard Medical Certificate')
    rerender(ui([{ ...rowC, rev: 3 }]))
    expect(screen.queryByText('1 selected')).toBeNull()
    pick('Select Charlie Guard Medical Certificate')
    expect(screen.getByText('1 selected')).toBeTruthy()
    fireEvent.click(approveSelected())
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s3'], expectedRevs: [{ id: 's3', rev: 3 }] }))
  })

  it('a selection with no address document sends no confirmation', async () => {
    mountRows([rowA, rowC])
    pick('Select Charlie Guard Medical Certificate')
    fireEvent.click(approveSelected())
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s3'], expectedRevs: [{ id: 's3', rev: 1 }] }))
  })

  it('select A, tick, Clear, select A again: the box is unticked', () => {
    mountRows([rowA])
    pick('Select Alpha Guard NBI Clearance')
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL))
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    pick('Select Alpha Guard NBI Clearance')
    expect((screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL) as HTMLInputElement).checked).toBe(false)
    expect(approveSelected().disabled).toBe(true)
  })

  it('a hidden selected row that reappears unticks the box (the tick was given for a smaller set)', async () => {
    const ui = (rows: unknown[]) => (
      <RenewalsQueueClient pending={rows as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />
    )
    const { rerender } = render(ui([rowA, rowB]))
    pick('Select Alpha Guard NBI Clearance')
    rerender(ui([rowB])) // a filter hides A; it stays in the remembered selection
    pick('Select Bravo Guard NBI Clearance')
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL))
    expect(approveSelected().disabled).toBe(false)
    rerender(ui([rowA, rowB])) // the filter is cleared: A is visible and selected again
    expect(screen.getByText('2 selected')).toBeTruthy()
    expect((screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL) as HTMLInputElement).checked).toBe(false)
    expect(approveSelected().disabled).toBe(true)
    fireEvent.click(screen.getByLabelText(ADDRESS_BULK_CHECK_LABEL))
    fireEvent.click(approveSelected())
    await waitFor(() => expect(h.bulk).toHaveBeenCalledWith({ submissionIds: ['s1', 's2'], expectedRevs: [{ id: 's1', rev: 1 }, { id: 's2', rev: 1 }], addressCheckedFor: [{ id: 's1', stamp: 'stamp-s1' }, { id: 's2', stamp: 'stamp-s2' }] }))
  })
})

describe('approver address check: History', () => {
  const decidedRow = (over: Record<string, unknown>) => ({
    ...pendingRow, status: 'approved', approvedExpiry: '2028-01-01', decidedAt: '2026-11-03T02:00:00Z', decidedByName: 'Approver One',
    approverCheck: null, ...over,
  })
  const mountDecided = (rows: unknown[]) => render(
    <RenewalsQueueClient pending={[]} decided={rows as never[]} decidedTotal={rows.length} decidedPage={0} decidedPageSize={10}
      decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />,
  )
  const checkedAt = '2026-11-03T02:00:00Z'

  it('shows who checked or corrected the address and when, and "old address kept" after a kept-old decision', () => {
    mountDecided([
      decidedRow({ id: 'm', guardName: 'Match Guard', approverCheck: { kind: 'matches', checkedAt, waiting: false, decision: null } }),
      decidedRow({ id: 'k', guardName: 'Kept Guard', approverCheck: { kind: 'corrected', checkedAt, waiting: false, decision: 'kept_old' } }),
    ])
    const when = formatPhtDateTime(checkedAt, 'medium')
    expect(screen.getAllByText(approverCheckLabel('matches', 'Approver One', when)).length).toBeGreaterThan(0)
    expect(screen.getAllByText(approverCheckLabel('corrected', 'Approver One', when)).length).toBeGreaterThan(0)
    expect(screen.getAllByText('· old address kept').length).toBeGreaterThan(0)
  })

  it('a waiting correction on a legacy row (no proposal row) and on a "same" row still shows Waiting and Decide', () => {
    const waiting = { kind: 'corrected', checkedAt, waiting: true, decision: null }
    mountDecided([
      decidedRow({ id: 'l', guardName: 'Legacy Guard', address: null, approverCheck: waiting }),
      decidedRow({ id: 'x', guardName: 'Same Guard', address: { check: 'same', decision: null, waiting: false, changedSinceUpload: false }, approverCheck: waiting }),
    ])
    // The table's Address cell shows Waiting + Decide; the phone card shows the chip and Decide address as its main button (2 rows each).
    const table = within(screen.getByRole('table'))
    expect(table.getAllByText('Waiting')).toHaveLength(2)
    expect(table.getAllByRole('button', { name: 'Decide' })).toHaveLength(2)
    expect(screen.getAllByText('Address waiting')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Decide address' })).toHaveLength(4) // card main + table Actions main
  })
})

describe('the waiting list row actions', () => {
  const openMenu = () => fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for / })[0], { key: 'Enter' })

  // Catches: the main button wired to a one-click decision instead of the scan preview (where the fields and Approve / Reject live), or a lapsed
  // row losing its menu Approve now that the Edit / Approve swap is gone.
  it.each([['a plain row', pendingRow], ['a lapsed row', { ...pendingRow, lapsedBeforeReview: true }]])('%s: Review is the main button and opens the scan preview; the menu holds Approve, Edit, Reject and Download, not View scan', async (_n, row) => {
    mount(true, row)
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    openMenu()
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent)).toEqual(['Approve', 'Edit', 'Reject', 'Download'])
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    expect(h.approve).not.toHaveBeenCalled() // Review decides nothing
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy() // the preview's own Approve
  })

  // Catches: a slow "Review" scan answer for row A landing after row B's Edit dialog opened, writing A's expiry / document number into B's fields
  // (or showing B's in A's preview), so approving one guard's renewal records another guard's date.
  it("a scan that finishes opening after another row's Edit was opened leaves that Edit untouched and opens no preview", async () => {
    const rowA = { ...pendingRow, id: 'sA', guardName: 'Guard A', employeeId: 'emp-a', filePath: 'emp-a/scan-a.pdf', fileName: 'scan-a.pdf', proposedExpiry: '2028-01-01', documentNumber: 'N-A' }
    const rowB = { ...pendingRow, id: 'sB', guardName: 'Guard B', employeeId: 'emp-b', filePath: 'emp-b/scan-b.pdf', fileName: 'scan-b.pdf', proposedExpiry: '2029-02-02', documentNumber: 'N-B' }
    let resolveA!: (v: { ok: true; data: { url: string } }) => void
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA = res as typeof resolveA }))
    render(
      <RenewalsQueueClient
        pending={[rowA, rowB] as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // row A: its scan is still opening
    fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for Guard B/ })[0], { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByLabelText('New expiry') as HTMLInputElement).value).toBe('2029-02-02')
    expect((within(dialog).getByLabelText('Document no.') as HTMLInputElement).value).toBe('N-B')
    resolveA({ ok: true, data: { url: 'https://signed.example/a.pdf' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getAllByRole('dialog')).toHaveLength(1) // only B's Edit: no preview for A opened on top
    expect(screen.queryByTitle('scan-a.pdf')).toBeNull()
    const after = screen.getByRole('dialog')
    expect((within(after).getByLabelText('New expiry') as HTMLInputElement).value).toBe('2029-02-02')
    expect((within(after).getByLabelText('Document no.') as HTMLInputElement).value).toBe('N-B')
  })

  // Catches: a slow "Review" scan answer for row A opening A's preview (with its Approve / Reject buttons) over row B's Reject dialog.
  it("a scan that finishes opening after another row's Reject dialog was opened opens no preview", async () => {
    const rowA = { ...pendingRow, id: 'sA', guardName: 'Guard A', employeeId: 'emp-a', filePath: 'emp-a/scan-a.pdf', fileName: 'scan-a.pdf' }
    const rowB = { ...pendingRow, id: 'sB', guardName: 'Guard B', employeeId: 'emp-b', filePath: 'emp-b/scan-b.pdf', fileName: 'scan-b.pdf' }
    let resolveA!: (v: { ok: true; data: { url: string } }) => void
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA = res as typeof resolveA }))
    render(
      <RenewalsQueueClient
        pending={[rowA, rowB] as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // row A: its scan is still opening
    fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for Guard B/ })[0], { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reject' }))
    expect((await screen.findByRole('dialog')).textContent).toContain('Reject renewal')
    resolveA({ ok: true, data: { url: 'https://signed.example/a.pdf' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getAllByRole('dialog')).toHaveLength(1) // only B's Reject dialog
    expect(screen.queryByTitle('scan-a.pdf')).toBeNull()
  })

  // Catches: a slow "Review" scan answer for row A opening A's preview (with its Approve / Reject buttons) over the Reopen dialog of a History row B.
  it("a scan that finishes opening after a History row's Reopen dialog was opened opens no preview", async () => {
    const rowA = { ...pendingRow, id: 'sA', guardName: 'Guard A', employeeId: 'emp-a', filePath: 'emp-a/scan-a.pdf', fileName: 'scan-a.pdf' }
    const rowB = { ...pendingRow, id: 'sB', guardName: 'Guard B', employeeId: 'emp-b', filePath: 'emp-b/scan-b.pdf', fileName: 'scan-b.pdf', status: 'rejected', rejectedReason: 'blurry', approvedExpiry: null, decidedAt: '2026-11-03T02:00:00Z', decidedByName: 'Approver One' }
    let resolveA!: (v: { ok: true; data: { url: string } }) => void
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA = res as typeof resolveA }))
    render(
      <RenewalsQueueClient
        pending={[rowA] as never[]} decided={[rowB] as never[]} decidedTotal={1} decidedPage={0} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // row A: its scan is still opening
    fireEvent.click(screen.getAllByRole('button', { name: 'Reopen' })[0])
    expect((await screen.findByRole('dialog')).textContent).toContain('Reopen renewal')
    resolveA({ ok: true, data: { url: 'https://signed.example/a.pdf' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getAllByRole('dialog')).toHaveLength(1) // only B's Reopen dialog
    expect(screen.queryByTitle('scan-a.pdf')).toBeNull()
  })

  // Catches: row A's superseded scan answer clearing row B's "Opening…" busy state early, so B's button looks idle (and can be clicked again) while its scan is still loading.
  it("a superseded scan answer does not clear the newer row's Opening… state", async () => {
    const rowA = { ...pendingRow, id: 'sA', guardName: 'Guard A', employeeId: 'emp-a', filePath: 'emp-a/scan-a.pdf', fileName: 'scan-a.pdf' }
    const rowB = { ...pendingRow, id: 'sB', guardName: 'Guard B', employeeId: 'emp-b', filePath: 'emp-b/scan-b.pdf', fileName: 'scan-b.pdf' }
    let resolveA!: (v: { ok: true; data: { url: string } }) => void
    let resolveB!: (v: { ok: true; data: { url: string } }) => void
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA = res as typeof resolveA }))
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveB = res as typeof resolveB }))
    render(
      <RenewalsQueueClient
        pending={[rowA, rowB] as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // row A: scan opening
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[1]) // row B: its scan opening too
    expect(screen.getAllByText('Opening…').length).toBeGreaterThan(0)
    resolveA({ ok: true, data: { url: 'https://signed.example/a.pdf' } }) // A answers late: dropped
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.queryByTitle('scan-a.pdf')).toBeNull()
    expect(screen.getAllByText('Opening…').length).toBeGreaterThan(0) // B is still opening
    resolveB({ ok: true, data: { url: 'https://signed.example/b.pdf' } })
    await waitFor(() => expect(screen.getByTitle('scan-b.pdf')).toBeTruthy())
  })

  // Catches: Review on row A, then B, then A again - A's FIRST (superseded) answer clearing A's SECOND request's busy state because both are "row A",
  // so the button re-enables and shows idle while the scan is still loading (a third click would start a fourth request).
  it("a superseded answer for row A does not clear row A's newer Opening… state (A, then B, then A again)", async () => {
    const rowA = { ...pendingRow, id: 'sA', guardName: 'Guard A', employeeId: 'emp-a', filePath: 'emp-a/scan-a.pdf', fileName: 'scan-a.pdf' }
    const rowB = { ...pendingRow, id: 'sB', guardName: 'Guard B', employeeId: 'emp-b', filePath: 'emp-b/scan-b.pdf', fileName: 'scan-b.pdf' }
    type Signed = (v: { ok: true; data: { url: string } }) => void
    let resolveA1!: Signed
    let resolveA2!: Signed
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA1 = res as Signed }))
    h.signed.mockImplementationOnce(() => new Promise(() => {})) // row B never answers in this test
    h.signed.mockImplementationOnce(() => new Promise((res) => { resolveA2 = res as Signed }))
    render(
      <RenewalsQueueClient
        pending={[rowA, rowB] as never[]} decided={[]} decidedTotal={0} decidedPage={1} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // A, first request
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[1]) // B
    fireEvent.click(screen.getAllByRole('button', { name: 'Review' })[0]) // A again: second request
    expect(screen.getAllByText('Opening…').length).toBeGreaterThan(0)
    resolveA1({ ok: true, data: { url: 'https://signed.example/a-old.pdf' } }) // the first A answer lands late: dropped
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.queryByTitle('scan-a.pdf')).toBeNull()
    expect(screen.getAllByText('Opening…').length).toBeGreaterThan(0) // A's second request is still loading
    resolveA2({ ok: true, data: { url: 'https://signed.example/a.pdf' } })
    await waitFor(() => expect(screen.getByTitle('scan-a.pdf')).toBeTruthy())
  })

  it('the menu Approve still approves a plain row', async () => {
    mount(true, pendingRow)
    await menuItem('Approve')
    await waitFor(() => expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 's1' })))
  })
})

describe('the History row actions', () => {
  const decided = (over: Record<string, unknown>) => ({ ...pendingRow, status: 'approved', approvedExpiry: '2028-01-01', decidedAt: '2026-11-03T02:00:00Z', decidedByName: 'Approver One', ...over })
  const mountHistory = (rows: unknown[], canEdit = true) => render(
    <RenewalsQueueClient pending={[]} decided={rows as never[]} decidedTotal={rows.length} decidedPage={0} decidedPageSize={10}
      decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit={canEdit} nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05" />,
  )
  const waiting = { check: 'different', decision: null, waiting: true, changedSinceUpload: false }

  // Catches: a rejected row's main button wired to the wrong dialog (or missing), so an admin cannot undo a rejection from the History list.
  it('a rejected row: the main button is Reopen and it opens the Reopen dialog', async () => {
    mountHistory([decided({ status: 'rejected', rejectedReason: 'blurry', approvedExpiry: null })])
    fireEvent.click(screen.getAllByRole('button', { name: 'Reopen' })[0])
    expect((await screen.findByRole('dialog')).textContent).toContain('Reopen renewal')
  })

  it('a row with an address waiting: the main button is Decide address and it opens the address dialog; View scan and Download are in the menu', async () => {
    mountHistory([decided({ address: waiting })])
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
    fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for / })[0], { key: 'Enter' })
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent)).toEqual(['View scan', 'Download'])
    fireEvent.keyDown(screen.getAllByRole('menuitem')[0], { key: 'Escape' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Decide address' })[0])
    expect((await screen.findByRole('dialog')).textContent).toContain('Decide the new address')
  })

  it('any other row, and a viewer, get View scan as the main button', async () => {
    mountHistory([decided({})])
    fireEvent.click(screen.getAllByRole('button', { name: 'View scan' })[0])
    await waitFor(() => expect(screen.getByTitle('nbi-scan.pdf')).toBeTruthy())
    cleanup()
    mountHistory([decided({ status: 'rejected', address: waiting })], false)
    expect(screen.getAllByRole('button', { name: 'View scan' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Decide address' })).toBeNull()
  })

  // Catches: the phone card's third chip landing under "Submitted by" ("Submitted by: Corrected" on a row with no submitter name).
  it('a corrected row that also has an address waiting: Corrected sits under "More flags", not "Submitted by"', () => {
    mountHistory([decided({ approvedExpiry: '2029-03-03', submittedByName: null, address: waiting })])
    const detail = (label: string) => Array.from(document.querySelectorAll('dt')).find((d) => d.textContent === label)?.nextElementSibling?.textContent
    expect(detail('More flags')).toContain('Corrected')
    expect(detail('Submitted by')).toBe('—')
  })

  // Catches: sort headers on the addresses-to-check list, whose RPC takes no sort: a click would change the URL and reset the page while the rows stay put.
  it('the addresses-to-check list has no sort headers; History has them', () => {
    const props = {
      pending: [], decided: [decided({ address: waiting })] as never[], decidedTotal: 1, decidedPage: 0, decidedPageSize: 10,
      decidedPageSizeOptions: [10, 25], decidedSort: null as never, canEdit: true, nowMs: Date.parse('2026-11-05T00:00:00Z'), today: '2026-11-05',
    }
    const { container } = render(<RenewalsQueueClient {...props} />)
    expect(container.querySelectorAll('th[aria-sort]').length).toBeGreaterThan(0)
    cleanup()
    const waitingView = render(<RenewalsQueueClient {...props} waitingMode waitingCount={1} />)
    expect(waitingView.container.querySelectorAll('th[aria-sort]').length).toBe(0)
  })
})
