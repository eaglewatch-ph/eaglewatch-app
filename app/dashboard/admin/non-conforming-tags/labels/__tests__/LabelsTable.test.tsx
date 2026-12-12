import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import LabelsTable, { type LabelRow } from '../LabelsTable'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

// create/update/deleteLabel no longer revalidatePath — this table's
// router.refresh() is the only repaint of the labels page.
const { refresh, create, update, del } = vi.hoisted(() => ({ refresh: vi.fn(), create: vi.fn(), update: vi.fn(), del: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../../actions', () => ({ createLabel: create, updateLabel: update, deleteLabel: del }))

const ROWS: LabelRow[] = [{ id: 'l1', label: 'No ID', sort_order: 1, active: true, tag_count: 0, locked: false }]

describe('LabelsTable', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { vi.clearAllMocks(); window.confirm = vi.fn(() => false); ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('create: refreshes once on ok, never on error', async () => {
    create.mockResolvedValueOnce({ ok: true })
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.change(screen.getByPlaceholderText('e.g. No ID'), { target: { value: 'Late' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(create).toHaveBeenCalledWith({ label: 'Late', sort_order: 0 })

    refresh.mockClear()
    create.mockResolvedValueOnce({ error: 'dup' })
    fireEvent.change(screen.getByPlaceholderText('e.g. No ID'), { target: { value: 'Late2' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await screen.findByText('dup')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('update (active toggle): refreshes once on ok, never on error', async () => {
    update.mockResolvedValueOnce({ ok: true })
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(update).toHaveBeenCalledWith({ id: 'l1', active: false })

    refresh.mockClear()
    update.mockResolvedValueOnce({ error: 'bad' })
    fireEvent.click(screen.getByRole('checkbox'))
    await screen.findByText('bad')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('delete: refreshes once on ok, never on error', async () => {
    del.mockResolvedValueOnce({ ok: true })
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(del).toHaveBeenCalledWith('l1')

    refresh.mockClear()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
    del.mockResolvedValueOnce({ error: 'in use' })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await screen.findByText('in use')
    expect(refresh).not.toHaveBeenCalled()
  })

  // ── label text blur: normalised before saving; no write for a change that is not one (T-33, T-34) ──
  // The label text box is the first textbox of the (single) row. getByDisplayValue would collapse the legacy spacing.
  const labelInput = () => screen.getAllByRole('textbox')[0] as HTMLInputElement

  it('blur saves the NORMALISED label (trimmed, inner whitespace collapsed)', async () => {
    update.mockResolvedValueOnce({ ok: true })
    render(<LabelsTable rows={ROWS} canEdit />)
    const input = labelInput()
    fireEvent.change(input, { target: { value: '  Late   arrival ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'l1', label: 'Late arrival' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('blur on a legacy un-normalised label that normalises to itself saves nothing (no rename is logged)', () => {
    const legacy: LabelRow[] = [{ ...ROWS[0], label: ' No   ID ' }]
    render(<LabelsTable rows={legacy} canEdit />)
    const input = labelInput()
    expect(input.value).toBe(' No   ID ')   // really un-normalised in the box
    fireEvent.focus(input)
    fireEvent.blur(input)
    // retyped to the same words with different spacing: still the same label
    fireEvent.change(input, { target: { value: 'No ID  ' } })
    fireEvent.blur(input)
    expect(update).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('blur with a case-only change is a real rename and still saves', async () => {
    update.mockResolvedValueOnce({ ok: true })
    render(<LabelsTable rows={ROWS} canEdit />)
    const input = labelInput()
    fireEvent.change(input, { target: { value: 'No Id' } })
    fireEvent.blur(input)
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'l1', label: 'No Id' }))
  })

  it('blur with a whitespace-only value saves nothing (the label cannot be emptied)', () => {
    render(<LabelsTable rows={ROWS} canEdit />)
    const input = labelInput()
    fireEvent.change(input, { target: { value: '    ' } })
    fireEvent.blur(input)
    expect(update).not.toHaveBeenCalled()
  })

  it('create: a REJECTED call shows a short message, keeps the typed label, refreshes once', async () => {
    create.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.change(screen.getByPlaceholderText('e.g. No ID'), { target: { value: 'Late' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    expect(await screen.findByText('Add failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect((screen.getByPlaceholderText('e.g. No ID') as HTMLInputElement).value).toBe('Late')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled())
  })

  it('update: a REJECTED call shows a short message and refreshes once', async () => {
    update.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('checkbox'))
    expect(await screen.findByText('Update failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('update: a REJECTED call with the server unreachable: no refresh, the connection toast shows, the message stays', async () => {
    ping.setReachable(false)
    update.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('checkbox'))
    expect(await screen.findByText('Update failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Update failed — check your connection and try again.')).toBeInTheDocument()
  })

  it('update: a returned error after an unreachable rejection still runs the refresh the rejected call left owed', async () => {
    ping.setReachable(false)
    update.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    update.mockResolvedValueOnce({ error: 'nope' })
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled())
    fireEvent.click(screen.getByRole('checkbox'))
    expect(await screen.findByText('nope')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('delete: a REJECTED call shows a short message and refreshes once', async () => {
    del.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<LabelsTable rows={ROWS} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText('Delete failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
  })

  it('an unknown tag count (null) renders as a dash, not 0', () => {
    render(<LabelsTable rows={[{ ...ROWS[0], tag_count: null }]} canEdit={false} />)
    expect(screen.getByText('—')).toBeInTheDocument()
  })

  it('the dash for an unknown count explains itself: a hover title and screen-reader text; a known count has neither', () => {
    const { rerender } = render(<LabelsTable rows={[{ ...ROWS[0], tag_count: null }]} canEdit={false} />)
    const dash = screen.getByText('—')
    expect(dash).toHaveAttribute('aria-hidden', 'true')
    expect(dash.parentElement).toHaveAttribute('title', 'Count unavailable')
    const sr = screen.getByText('Count unavailable')
    expect(sr).toHaveClass('sr-only')
    rerender(<LabelsTable rows={[{ ...ROWS[0], tag_count: 0 }]} canEdit={false} />)
    expect(screen.queryByText('Count unavailable')).toBeNull()
    expect(screen.queryByTitle('Count unavailable')).toBeNull()
  })
})
