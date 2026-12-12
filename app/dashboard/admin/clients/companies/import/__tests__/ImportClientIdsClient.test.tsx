import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { buildImportPreview, type ParsedRow, type ClientLite, type GroupLite, type ColumnMapping } from '@/lib/clients/client-id-import'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const previewClientIdImport = vi.fn()
const commitClientIdImport = vi.fn()
vi.mock('../actions', () => ({
  previewClientIdImport: (...a: unknown[]) => previewClientIdImport(...a),
  commitClientIdImport: (...a: unknown[]) => commitClientIdImport(...a),
}))
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
// A native <select> stands in for the combobox: the test cares what "Map to…" does, not how the popover opens.
vi.mock('@/components/SearchableSelect', () => ({
  default: ({ value, onChange, options, ariaLabel }: {
    value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; ariaLabel?: string
  }) => (
    <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— pick —</option>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}))

import ImportClientIdsClient from '../ImportClientIdsClient'
import type { PreviewPayload } from '../actions'

const HEADERS = ['Company', 'Client No', 'Group']
const MAPPING: ColumnMapping = { name: 0, clientNumber: 1, group: 2 }
const GROUPS: GroupLite[] = [{ id: 'g1', name: 'Ayala' }]
const CLIENTS: ClientLite[] = [
  { id: 'c1', name: 'Alpha Corp', client_number: null, client_group_id: null },       // fills a blank
  { id: 'c2', name: 'Beta Trading', client_number: 10, client_group_id: null },       // overwrites 10 -> 20
  { id: 'c3', name: 'Gamma Foods', client_number: 30, client_group_id: 'g1' },        // already up to date
  { id: 'c4', name: 'Delta Realty', client_number: null, client_group_id: null },     // fills + new group
  { id: 'c5', name: 'Zeta Holding', client_number: null, client_group_id: null },     // the unmatched row maps here
  { id: 'c6', name: 'Epsilon Mining', client_number: null, client_group_id: null },   // conflict pair
  { id: 'c7', name: 'Eta Logistics', client_number: null, client_group_id: null },    // conflict pair
  { id: 'c8', name: 'Theta Overwrite', client_number: 80, client_group_id: null },    // second overwrite
]
const ROWS: ParsedRow[] = [
  { rowNumber: 4, name: 'Alpha Corp', clientNumber: 1, group: null, error: null },
  { rowNumber: 5, name: 'Beta Trading', clientNumber: 20, group: null, error: null },
  { rowNumber: 6, name: 'Gamma Foods', clientNumber: 30, group: 'Ayala', error: null },
  { rowNumber: 7, name: 'Delta Realty', clientNumber: 40, group: 'Brand New Group', error: null },
  { rowNumber: 8, name: 'Zeta Holdings Ltd', clientNumber: 50, group: null, error: null },
  { rowNumber: 9, name: 'Epsilon Mining', clientNumber: 99, group: null, error: null },
  { rowNumber: 10, name: 'Eta Logistics', clientNumber: 99, group: null, error: null },
  { rowNumber: 11, name: 'Ghost Company', clientNumber: 7, group: null, error: null },
  { rowNumber: 12, name: 'Broken Row', clientNumber: null, group: null, error: 'Client ID not a whole number > 0' },
  { rowNumber: 13, name: 'Theta Overwrite', clientNumber: 81, group: null, error: null },
]

function payload(over: Partial<PreviewPayload> = {}): PreviewPayload {
  const parsed = { rows: ROWS, ignoredBlank: 2 }
  return {
    sheets: ['Sheet1'], sheet: 'Sheet1', headerRowIndex: 2, headers: HEADERS, mapping: MAPPING,
    sample: [
      ['Alpha Corp', 1, ''], ['Beta Trading', 20, ''], ['Gamma Foods', 30, 'Ayala'], ['Delta Realty', 40, 'Brand New Group'],
      ['Zeta Holdings Ltd', 50, null],
    ],
    parsed, clients: CLIENTS, groups: GROUPS,
    preview: buildImportPreview({ ...parsed, clients: CLIENTS, groups: GROUPS }),
    ...over,
  }
}

const file = () => new File(['x'], 'clients.csv', { type: 'text/csv' })
async function upload(f = file()) {
  const input = screen.getByLabelText(/file/i) as HTMLInputElement
  fireEvent.change(input, { target: { files: [f] } })
  await screen.findByText(/Header row/)
  // the transition that ran the upload settles a tick after the mapping step renders; controls are disabled until then
  await waitFor(() => expect((screen.getByLabelText('Company name') as HTMLSelectElement).disabled).toBe(false))
  return f
}
// The error alert renders as soon as the action resolves, but the transition that ran it settles a tick later, and until
// then the sheet picker and "Choose a different file" are disabled (a click on a disabled button does nothing). A slow
// runner lands in that gap, so wait for the controls to enable before driving them.
async function pickerSettled() {
  await waitFor(() => {
    expect((screen.getByLabelText('Sheet') as HTMLSelectElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: 'Choose a different file' }) as HTMLButtonElement).disabled).toBe(false)
  })
}
async function toPreview() {
  const f = await upload()
  fireEvent.click(screen.getByRole('button', { name: 'Show preview' }))
  await screen.findByText(/Will update/)
  return f
}
const footer = () => screen.getByTestId('import-footer')
// By the row's own first cell text: the Map to… picker lists every company, so a plain textContent match hits other rows.
const rowFor = (name: string) =>
  screen.getAllByRole('row').find((r) => Array.from(r.querySelectorAll('td')).some((td) => td.textContent?.startsWith(name))) as HTMLElement
const tick = (name: string) => fireEvent.click(within(rowFor(name)).getByRole('checkbox'))
const confirmBtn = () => screen.getByRole('button', { name: /^Confirm import/ })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  previewClientIdImport.mockResolvedValue({ ok: true, data: payload() })
  commitClientIdImport.mockResolvedValue({ ok: true, updated: 48, groupsCreated: 6, groupsAssigned: 12, importId: 'i1', auditFailed: false })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ImportClientIdsClient', () => {
  it('idle: accepts csv and xlsx (not legacy xls) and explains that companies are matched, never created', () => {
    render(<ImportClientIdsClient />)
    expect((screen.getByLabelText(/file/i) as HTMLInputElement).accept).toBe('.csv,.xlsx')
    expect(screen.getByText(/we match companies by name and never create new ones/i)).toBeTruthy()
  })

  it('upload sends the file and lands on the mapping step with dropdowns pre-filled and 5 sample rows', async () => {
    render(<ImportClientIdsClient />)
    const f = await upload()
    const fd = previewClientIdImport.mock.calls[0][0] as FormData
    expect(fd.get('file')).toBe(f)
    expect(fd.has('mapping')).toBe(false)
    // Every column was detected and the first screen is STILL the mapping step.
    expect(screen.getByText('Header row: row 3')).toBeTruthy()
    expect((screen.getByLabelText('Company name') as HTMLSelectElement).value).toBe('0')
    expect((screen.getByLabelText('Client ID') as HTMLSelectElement).value).toBe('1')
    expect((screen.getByLabelText('Group') as HTMLSelectElement).value).toBe('2')
    const sampleRows = within(screen.getByTestId('sample')).getAllByRole('row')
    expect(sampleRows).toHaveLength(1 + 5)   // header + 5
    expect(screen.queryByText(/Will update/)).toBeNull()
  })

  it('changing a dropdown re-previews the SAME file with the new mapping and stays on the mapping step', async () => {
    render(<ImportClientIdsClient />)
    const f = await upload()
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: '2' } })
    await waitFor(() => expect(previewClientIdImport).toHaveBeenCalledTimes(2))
    const fd = previewClientIdImport.mock.calls[1][0] as FormData
    expect(fd.get('file')).toBe(f)
    expect(JSON.parse(fd.get('mapping') as string)).toEqual({ name: 0, clientNumber: 2, group: 2 })
    expect(await screen.findByText(/Header row/)).toBeTruthy()
    expect(screen.queryByText(/Will update/)).toBeNull()
  })

  it('shows the sheet picker only for a workbook with several sheets, and a sheet change sends `sheet`', async () => {
    render(<ImportClientIdsClient />)
    await upload()
    expect(screen.queryByLabelText('Sheet')).toBeNull()
    cleanup()
    previewClientIdImport.mockClear()
    previewClientIdImport.mockResolvedValue({ ok: true, data: payload({ sheets: ['Sheet1', 'Clients'] }) })
    render(<ImportClientIdsClient />)
    const f = await upload()
    fireEvent.change(screen.getByLabelText('Sheet'), { target: { value: 'Clients' } })
    await waitFor(() => expect(previewClientIdImport).toHaveBeenCalledTimes(2))
    const fd = previewClientIdImport.mock.calls[1][0] as FormData
    expect(fd.get('sheet')).toBe('Clients')
    expect(fd.get('file')).toBe(f)
    expect(fd.has('mapping')).toBe(false)   // another sheet has other headers: let the server re-detect
  })

  // R3-B1: a failed read of a multi-sheet workbook keeps the sheet list, so the picker is shown beside the error.
  it('an error that carries the sheet list shows the picker; choosing a sheet re-sends the same file with that sheet', async () => {
    previewClientIdImport.mockResolvedValueOnce({
      error: 'No header row found. The file needs a row of column names.', sheets: ['Sheet1', 'Clients'], sheet: 'Sheet1',
    })
    render(<ImportClientIdsClient />)
    const f = file()
    fireEvent.change(screen.getByLabelText(/file/i), { target: { files: [f] } })
    expect((await screen.findByRole('alert')).textContent).toContain('No header row found')
    const picker = screen.getByLabelText('Sheet') as HTMLSelectElement
    expect(picker.value).toBe('Sheet1')
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['Sheet1', 'Clients'])
    expect(screen.queryByRole('button', { name: 'Show preview' })).toBeNull()
    previewClientIdImport.mockResolvedValueOnce({ ok: true, data: payload({ sheets: ['Sheet1', 'Clients'], sheet: 'Clients' }) })
    fireEvent.change(picker, { target: { value: 'Clients' } })
    await waitFor(() => expect(previewClientIdImport).toHaveBeenCalledTimes(2))
    const fd = previewClientIdImport.mock.calls[1][0] as FormData
    expect(fd.get('sheet')).toBe('Clients')
    expect(fd.get('file')).toBe(f)
    expect(await screen.findByText(/Header row/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByLabelText('Sheet') as HTMLSelectElement).value).toBe('Clients')   // the picker now lives in the mapping step
  })

  it('a chosen sheet that fails keeps its error and the picker, and "Choose a different file" starts over', async () => {
    previewClientIdImport.mockResolvedValueOnce({ error: 'This sheet has more than 50 columns. Keep only the client columns and retry.', sheets: ['A', 'B'], sheet: 'A' })
    render(<ImportClientIdsClient />)
    fireEvent.change(screen.getByLabelText(/file/i), { target: { files: [file()] } })
    await screen.findByRole('alert')
    await pickerSettled()
    previewClientIdImport.mockResolvedValueOnce({ error: 'No header row found. The file needs a row of column names.', sheets: ['A', 'B'], sheet: 'B' })
    fireEvent.change(screen.getByLabelText('Sheet'), { target: { value: 'B' } })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('No header row found'))
    expect((screen.getByLabelText('Sheet') as HTMLSelectElement).value).toBe('B')
    await pickerSettled()
    fireEvent.click(screen.getByRole('button', { name: 'Choose a different file' }))
    expect(screen.queryByLabelText('Sheet')).toBeNull()
    expect(screen.getByLabelText(/file/i)).toBeTruthy()
  })

  it('an error without a sheet list shows no picker', async () => {
    previewClientIdImport.mockResolvedValueOnce({ error: 'No header row found. The file needs a row of column names.' })
    render(<ImportClientIdsClient />)
    fireEvent.change(screen.getByLabelText(/file/i), { target: { files: [file()] } })
    await screen.findByRole('alert')
    expect(screen.queryByLabelText('Sheet')).toBeNull()
  })

  it('Show preview stays disabled until Company name and Client ID are mapped', async () => {
    previewClientIdImport.mockResolvedValue({
      ok: true, data: payload({ mapping: { name: 0, clientNumber: null, group: null }, parsed: { rows: [], ignoredBlank: 0 } }),
    })
    render(<ImportClientIdsClient />)
    await upload()
    const show = screen.getByRole('button', { name: 'Show preview' }) as HTMLButtonElement
    expect(show.disabled).toBe(true)
    previewClientIdImport.mockResolvedValue({ ok: true, data: payload() })
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: '1' } })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Show preview' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Show preview' }))
    expect(await screen.findByText(/Will update/)).toBeTruthy()
  })

  it('preview: fills ticked, overwrites amber and unticked, up-to-date collapsed, new groups, unmatched, conflicts', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    const alpha = rowFor('Alpha Corp')
    expect(within(alpha).getByRole('checkbox')).toHaveProperty('checked', true)
    expect(alpha.textContent).toContain('— → 1')
    const beta = rowFor('Beta Trading')
    expect(within(beta).getByRole('checkbox')).toHaveProperty('checked', false)
    expect(beta.textContent).toContain('10 → 20')
    expect(beta.className).toContain('bg-amber-50')
    expect(beta.className).toContain('border-amber-200')
    // Already up to date (1) is a closed <details>
    const upToDate = screen.getByText('Already up to date (1)').closest('details')!
    expect(upToDate.open).toBe(false)
    // New group with company count
    const newGroups = screen.getByTestId('new-groups')
    expect(newGroups.textContent).toContain('Brand New Group')
    expect(newGroups.textContent).toContain('1 company')
    // Unmatched with a suggestion and a Map to… picker
    const unmatched = rowFor('Zeta Holdings Ltd')
    expect(unmatched.textContent).toContain('Zeta Holding')
    expect(within(unmatched).getByLabelText('Map Zeta Holdings Ltd to a company')).toBeTruthy()
    expect(screen.getByText('Ghost Company')).toBeTruthy()
    // Conflicts name their reason; read errors show theirs
    expect(rowFor('Epsilon Mining').textContent).toContain('Client ID 99 appears more than once in the file')
    expect(rowFor('Broken Row').textContent).toContain('Client ID not a whole number > 0')
  })

  it('ticking an overwrite recomputes locally (no server call) and the footer count goes up', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    expect(footer().textContent).toContain('Apply 2 changes in one step. 7 rows will be skipped.')
    const calls = previewClientIdImport.mock.calls.length
    tick('Beta Trading')
    expect(footer().textContent).toContain('Apply 3 changes in one step. 6 rows will be skipped.')
    expect(previewClientIdImport.mock.calls.length).toBe(calls)
    expect(commitClientIdImport).not.toHaveBeenCalled()
  })

  it('the header checkbox of a kind ticks and unticks every selectable row of that kind', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    const changes = screen.getByRole('checkbox', { name: /select all .*replace an existing value/i }) as HTMLInputElement
    const fills = screen.getByRole('checkbox', { name: /select all .*fill/i }) as HTMLInputElement
    expect(changes.checked).toBe(false)
    expect(fills.checked).toBe(true)
    fireEvent.click(changes)
    expect(within(rowFor('Beta Trading')).getByRole('checkbox')).toHaveProperty('checked', true)
    expect(within(rowFor('Theta Overwrite')).getByRole('checkbox')).toHaveProperty('checked', true)
    expect(footer().textContent).toContain('Apply 4 changes')
    expect((screen.getByRole('checkbox', { name: /select all .*replace an existing value/i }) as HTMLInputElement).checked).toBe(true)
    // untick everything that fills: the fills header leaves the overwrites alone
    fireEvent.click(fills)
    expect(within(rowFor('Alpha Corp')).getByRole('checkbox')).toHaveProperty('checked', false)
    expect(within(rowFor('Delta Realty')).getByRole('checkbox')).toHaveProperty('checked', false)
    expect(within(rowFor('Beta Trading')).getByRole('checkbox')).toHaveProperty('checked', true)
    expect(footer().textContent).toContain('Apply 2 changes')
  })

  it('mapping an unmatched row moves it into Will update', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    expect(footer().textContent).toContain('Apply 2 changes')
    fireEvent.change(screen.getByLabelText('Map Zeta Holdings Ltd to a company'), { target: { value: 'c5' } })
    const mapped = rowFor('Zeta Holdings Ltd')
    expect(mapped.textContent).toContain('Zeta Holding')
    expect(within(mapped).getByRole('checkbox')).toHaveProperty('checked', true)
    expect(within(mapped).queryByLabelText('Map Zeta Holdings Ltd to a company')).toBeNull()
    expect(footer().textContent).toContain('Apply 3 changes')
  })

  it('footer: acknowledgement required while rows are skipped; Confirm disabled when nothing would change', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    expect((confirmBtn() as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    expect((confirmBtn() as HTMLButtonElement).disabled).toBe(false)
    // changing the plan clears the acknowledgement: M changed
    tick('Beta Trading')
    expect((confirmBtn() as HTMLButtonElement).disabled).toBe(true)
    // untick every fill: N = 0 -> disabled even with the box ticked
    fireEvent.click(screen.getByRole('checkbox', { name: /select all .*fill/i }))
    fireEvent.click(within(rowFor('Beta Trading')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    expect(footer().textContent).toContain('Apply 0 changes')
    expect((confirmBtn() as HTMLButtonElement).disabled).toBe(true)
  })

  it('no acknowledgement box when nothing is skipped', async () => {
    const rows: ParsedRow[] = [ROWS[0]]
    const parsed = { rows, ignoredBlank: 0 }
    previewClientIdImport.mockResolvedValue({
      ok: true, data: payload({ parsed, preview: buildImportPreview({ ...parsed, clients: CLIENTS, groups: GROUPS }) }),
    })
    render(<ImportClientIdsClient />)
    await toPreview()
    expect(footer().textContent).toContain('Apply 1 change in one step. 0 rows will be skipped.')
    expect(screen.queryByRole('checkbox', { name: /rows will be skipped/i })).toBeNull()
    expect((confirmBtn() as HTMLButtonElement).disabled).toBe(false)
  })

  it('confirm sends the plan, then shows the done screen with links', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('48 companies updated, 6 groups created')).toBeTruthy()
    const arg = commitClientIdImport.mock.calls[0][0] as { rows: { clientId: string }[] }
    expect(arg.rows.map((r) => r.clientId).sort()).toEqual(['c1', 'c4'])
    expect(screen.getByRole('link', { name: 'Companies' }).getAttribute('href')).toBe('/dashboard/admin/clients/companies')
    expect(screen.getByRole('link', { name: 'Client Groups' }).getAttribute('href')).toBe('/dashboard/admin/clients/companies/groups')
    expect(screen.queryByText(/audit record could not be saved/)).toBeNull()
  })

  it('a stale commit re-previews with the same file and mapping, then shows the banner above the fresh preview', async () => {
    commitClientIdImport.mockResolvedValue({ error: 'Something changed since you loaded this; review the updated preview.', stale: true })
    render(<ImportClientIdsClient />)
    const f = await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    const fresh = payload({ clients: CLIENTS.map((c) => (c.id === 'c1' ? { ...c, client_number: 1 } : c)) })
    previewClientIdImport.mockResolvedValue({ ok: true, data: fresh })
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('Something changed since you loaded this; review the updated preview.')).toBeTruthy()
    await waitFor(() => expect(previewClientIdImport).toHaveBeenCalledTimes(2))
    const fd = previewClientIdImport.mock.calls[1][0] as FormData
    expect(fd.get('file')).toBe(f)
    expect(JSON.parse(fd.get('mapping') as string)).toEqual(MAPPING)
    expect(fd.get('sheet')).toBe('Sheet1')
    // back on the preview (not the mapping step), with the decisions and acknowledgement reset
    expect(screen.getByText(/Will update/)).toBeTruthy()
    expect(screen.queryByText('Header row: row 3')).toBeNull()
    // the button reads "Importing…" until the transition that ran the re-preview settles
    await waitFor(() => expect((confirmBtn() as HTMLButtonElement).disabled).toBe(true))
    expect(screen.getByText('Already up to date (2)')).toBeTruthy()
  })

  it('auditFailed shows the keep-your-snapshot warning on the done screen', async () => {
    commitClientIdImport.mockResolvedValue({ ok: true, updated: 2, groupsCreated: 0, groupsAssigned: 0, importId: 'i1', auditFailed: true })
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('2 companies updated, 0 groups created')).toBeTruthy()
    expect(screen.getByText('Imported, but the audit record could not be saved. Keep the pre-import snapshot.')).toBeTruthy()
  })

  it('a rate-limit result shows its message, not the code', async () => {
    previewClientIdImport.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'Too many requests. Wait a minute.' })
    render(<ImportClientIdsClient />)
    fireEvent.change(screen.getByLabelText(/file/i), { target: { files: [file()] } })
    expect(await screen.findByText('Too many requests. Wait a minute.')).toBeTruthy()
    expect(screen.queryByText('rate_limit_exceeded')).toBeNull()
  })

  it('a commit rate-limit result also shows its message and keeps the preview', async () => {
    commitClientIdImport.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'Too many requests. Wait a minute.' })
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('Too many requests. Wait a minute.')).toBeTruthy()
    expect(screen.getByText(/Will update/)).toBeTruthy()
  })

  it('a rejected preview shows fixed retry text and a breadcrumb, never the exception text', async () => {
    previewClientIdImport.mockRejectedValue(new Error('secret stack detail'))
    render(<ImportClientIdsClient />)
    fireEvent.change(screen.getByLabelText(/file/i), { target: { files: [file()] } })
    expect(await screen.findByText('Could not read the file. Try again.')).toBeTruthy()
    expect(screen.queryByText(/secret stack detail/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'client-ids-import:preview')
  })

  it('a rejected confirm says the import may already be applied, with a breadcrumb and one refresh', async () => {
    commitClientIdImport.mockRejectedValue(new Error('boom'))
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('Import failed — check your connection and try again. It may already be applied.')).toBeTruthy()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'client-ids-import:commit')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/boom/)).toBeNull()
  })

  it('a rejected confirm with the server unreachable: no refresh, the connection toast is shown, the failure text and the preview stay', async () => {
    ping.setReachable(false)
    commitClientIdImport.mockRejectedValue(new Error('boom'))
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    expect(await screen.findByText('Import failed — check your connection and try again. It may already be applied.')).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Import failed — check your connection and try again. It may already be applied.')).toBeTruthy()
    expect(screen.getByText(/Will update/)).toBeTruthy()
  })

  it('a stale or error result after an unreachable rejected confirm still owes the refresh (the first commit may have landed)', async () => {
    ping.setReachable(false)
    commitClientIdImport.mockRejectedValueOnce(new Error('boom'))
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('checkbox', { name: /rows will be skipped/i }))
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(confirmBtn()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the second confirm comes back stale (nothing written, nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    commitClientIdImport.mockResolvedValueOnce({ error: 'Something changed since you loaded this; review the updated preview.', stale: true })
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Something changed since you loaded this; review the updated preview.')).toBeTruthy()
  })

  // Final review A3 / B2-3 / B2-4 / B2-5.
  it('"Choose a different file" is disabled while a re-preview is in flight', async () => {
    render(<ImportClientIdsClient />)
    await upload()
    let finish: (v: unknown) => void = () => {}
    previewClientIdImport.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: '2' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose a different file' })).toBeDisabled())
    finish({ ok: true, data: payload() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose a different file' })).toBeEnabled())
    expect(screen.getByText(/Header row/)).toBeTruthy()
  })

  it('the file input is cleared after every pick, so the same file can be picked again after a failure', async () => {
    previewClientIdImport.mockResolvedValueOnce({ error: 'Could not read this file. Save it again as .xlsx or .csv and retry.' })
    render(<ImportClientIdsClient />)
    const input = screen.getByLabelText(/file/i) as HTMLInputElement
    let value = 'C:\\fakepath\\clients.csv'
    Object.defineProperty(input, 'value', { configurable: true, get: () => value, set: (v: string) => { value = v } })
    fireEvent.change(input, { target: { files: [file()] } })
    expect(value).toBe('')
    expect(await screen.findByText(/Could not read this file/)).toBeTruthy()
    value = 'C:\\fakepath\\clients.csv'
    fireEvent.change(input, { target: { files: [file()] } })
    expect(value).toBe('')
    expect(await screen.findByText(/Header row/)).toBeTruthy()
    expect(previewClientIdImport).toHaveBeenCalledTimes(2)
  })

  it('while the commit is in flight the rows, mapping, acknowledgement and "Change columns" are disabled', async () => {
    let finish: (v: unknown) => void = () => {}
    commitClientIdImport.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    render(<ImportClientIdsClient />)
    await toPreview()
    const ack = screen.getByRole('checkbox', { name: /rows will be skipped/i })
    fireEvent.click(ack)
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change columns' })).toBeDisabled())
    expect(within(rowFor('Alpha Corp')).getByRole('checkbox')).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Select all rows that fill blank values' })).toBeDisabled()
    expect(ack).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Map Ghost Company to a company' })).toBeDisabled()
    finish({ ok: true, updated: 2, groupsCreated: 1, groupsAssigned: 1, importId: 'i1', auditFailed: false })
    expect(await screen.findByText('2 companies updated, 1 group created')).toBeTruthy()
  })

  it('each row checkbox names its source row, so same-named rows differ', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    expect(screen.getByRole('checkbox', { name: 'Include row 4, Alpha Corp' })).toBeTruthy()
  })

  it('"Change columns" returns from the preview to the mapping step', async () => {
    render(<ImportClientIdsClient />)
    await toPreview()
    fireEvent.click(screen.getByRole('button', { name: 'Change columns' }))
    expect(screen.getByText('Header row: row 3')).toBeTruthy()
  })
})
