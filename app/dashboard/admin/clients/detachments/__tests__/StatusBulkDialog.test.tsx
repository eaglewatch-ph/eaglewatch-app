import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import StatusBulkDialog from '../StatusBulkDialog'
import { DEFAULT_BULK_CONFIRM_THRESHOLD, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'

const TODAY = '2026-10-07'
const selection: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

function setup(over: Partial<React.ComponentProps<typeof StatusBulkDialog>> = {}) {
  const onApply = vi.fn(async () => ({ ok: true as const, applied: 2 }))
  const onResult = vi.fn()
  const props = {
    open: true, target: 'terminated' as const, selection, capturedCount: 2, datedCount: 0,
    filterSummary: 'all', today: TODAY, recount: vi.fn(async () => 2),
    onApply, onResult, onCancel: vi.fn(), ...over,
  }
  render(<StatusBulkDialog {...props} />)
  return { onApply, onResult, props }
}
const btn = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

describe('StatusBulkDialog: terminate', () => {
  it('shows the count, defaults the date to today, applies with it and hands the result up', async () => {
    const { onApply, onResult } = setup()
    expect(screen.getByText('Terminate 2 detachments')).toBeTruthy()
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.value).toBe(TODAY)
    expect(input.max).toBe(TODAY)
    fireEvent.click(btn('Terminate'))
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ ok: true, applied: 2 }))
    expect(onApply).toHaveBeenCalledWith('terminated', selection, { endDate: TODAY })
  })
  it('blocks a future date with the copy', () => {
    setup()
    fireEvent.change(screen.getByLabelText('Termination date'), { target: { value: '2026-10-08' } })
    expect(screen.getByText("The termination date can't be after today.")).toBeTruthy()
    expect(btn('Terminate').disabled).toBe(true)
  })
  it('typed gate: Apply stays disabled above the threshold until the count is typed', () => {
    const n = DEFAULT_BULK_CONFIRM_THRESHOLD + 1
    setup({ capturedCount: n })
    expect(btn('Terminate').disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(`Type ${n} to confirm`), { target: { value: String(n) } })
    expect(btn('Terminate').disabled).toBe(false)
  })
  it('a server error shows inside the dialog and does not call onResult', async () => {
    const onApply = vi.fn(async () => ({ ok: false as const, error: '1 store(s) start after 2026-10-07: Alpha — pick a later termination date.' }))
    const { onResult } = setup({ onApply })
    fireEvent.click(btn('Terminate'))
    expect(await screen.findByText(/start after 2026-10-07: Alpha/)).toBeTruthy()
    expect(onResult).not.toHaveBeenCalled()
    expect(btn('Terminate').disabled).toBe(false)
  })
  it('filter mode: the server recount of the whole selection is used as-is (no client-side subtraction)', async () => {
    const recount = vi.fn(async () => 10)
    const sel: BulkSelection = { mode: 'filter', filter: {} as never, excludedIds: ['x'] }
    setup({ selection: sel, capturedCount: 3, recount })
    expect(await screen.findByText('Terminate 10 detachments')).toBeTruthy()
    expect(recount).toHaveBeenCalledWith(sel)
  })
  it('stale exclusion: server says 26 with one obsolete exclusion -> still 26, typed gate required', async () => {
    const n = DEFAULT_BULK_CONFIRM_THRESHOLD + 1
    const recount = vi.fn(async () => n)
    setup({ selection: { mode: 'filter', filter: {} as never, excludedIds: ['gone'] }, capturedCount: 3, recount })
    expect(await screen.findByText(`Terminate ${n} detachments`)).toBeTruthy()
    expect(screen.getByLabelText(`Type ${n} to confirm`)).toBeTruthy()
    expect(btn('Terminate').disabled).toBe(true)
  })
})

describe('StatusBulkDialog: reactivate with dated stores', () => {
  it('asks the question; Apply is disabled until a choice; reopened sends the date', async () => {
    const { onApply } = setup({ target: 'operational', datedCount: 2 })
    expect(screen.getByText('Set 2 detachments to Operational')).toBeTruthy()
    expect(screen.getByText('2 of these stores have a termination date.')).toBeTruthy()
    expect(btn('Set to Operational').disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('The store reopened — keep the closed period'))
    fireEvent.change(screen.getByLabelText('Reopened on'), { target: { value: '2026-10-01' } })
    expect(btn('Set to Operational').disabled).toBe(false)
    fireEvent.click(btn('Set to Operational'))
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('operational', selection, { reopen: { kind: 'reopened', on: '2026-10-01' } }))
  })
  it('mistake needs no date', async () => {
    const { onApply } = setup({ target: 'single_post', datedCount: 1 })
    expect(screen.getByText('1 of these stores has a termination date.')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('The termination was a mistake — erase it'))
    fireEvent.click(btn('Set to Single Post'))
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('single_post', selection, { reopen: { kind: 'mistake' } }))
  })
  it('a future reopening date is refused with the copy', () => {
    setup({ target: 'operational', datedCount: 2 })
    fireEvent.click(screen.getByLabelText('The store reopened — keep the closed period'))
    fireEvent.change(screen.getByLabelText('Reopened on'), { target: { value: '2026-10-08' } })
    expect(screen.getByText("The reopening date can't be after today.")).toBeTruthy()
    expect(btn('Set to Operational').disabled).toBe(true)
  })
  it('no dated stores: no question, applies with no options', async () => {
    const { onApply } = setup({ target: 'operational', datedCount: 0 })
    expect(screen.queryByLabelText('The store reopened — keep the closed period')).toBeNull()
    fireEvent.click(btn('Set to Operational'))
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('operational', selection, {}))
  })
})

describe('StatusBulkDialog: stale click-time datedCount', () => {
  const USE_REACTIVATE = 'Use Reactivate to say whether the termination was a mistake or the store reopened.'
  it('a "Use Reactivate…" refusal reveals the mistake/reopened question instead of a dead end, and the retry sends the choice', async () => {
    const onApply = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: USE_REACTIVATE })
      .mockResolvedValueOnce({ ok: true as const, applied: 2 })
    const { onResult } = setup({ target: 'operational', datedCount: 0, onApply })
    expect(screen.queryByLabelText('The store reopened — keep the closed period')).toBeNull()
    fireEvent.click(btn('Set to Operational'))
    expect(await screen.findByText('Some of these stores have a termination date.')).toBeTruthy()
    expect(onResult).not.toHaveBeenCalled()
    expect(btn('Set to Operational').disabled).toBe(true) // must answer first
    fireEvent.click(screen.getByLabelText('The termination was a mistake — erase it'))
    fireEvent.click(btn('Set to Operational'))
    await waitFor(() => expect(onApply).toHaveBeenLastCalledWith('operational', selection, { reopen: { kind: 'mistake' } }))
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ ok: true, applied: 2 }))
  })
  it('any other refusal does NOT reveal the question', async () => {
    const onApply = vi.fn(async () => ({ ok: false as const, error: 'Read-only access' }))
    setup({ target: 'operational', datedCount: 0, onApply })
    fireEvent.click(btn('Set to Operational'))
    expect(await screen.findByText('Read-only access')).toBeTruthy()
    expect(screen.queryByLabelText('The store reopened — keep the closed period')).toBeNull()
  })
})

describe('StatusBulkDialog: a failed recount fails closed', () => {
  it('rejected recount: alert + Apply disabled (captured 25 is under the gate); Retry -> 26 applies the typed gate', async () => {
    const recount = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(DEFAULT_BULK_CONFIRM_THRESHOLD + 1)
    const sel: BulkSelection = { mode: 'filter', filter: {} as never, excludedIds: ['x'] }
    setup({ selection: sel, capturedCount: DEFAULT_BULK_CONFIRM_THRESHOLD, recount })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn.t recount the selection — try again\./)
    expect(btn('Terminate').disabled).toBe(true)
    fireEvent.click(btn('Retry'))
    const typed = await screen.findByLabelText(`Type ${DEFAULT_BULK_CONFIRM_THRESHOLD + 1} to confirm`)
    expect(recount).toHaveBeenCalledTimes(2)
    expect(recount).toHaveBeenLastCalledWith(sel)
    expect(screen.queryByText(/Couldn.t recount/)).toBeNull()
    expect(btn('Terminate').disabled).toBe(true)
    fireEvent.change(typed, { target: { value: String(DEFAULT_BULK_CONFIRM_THRESHOLD + 1) } })
    expect(btn('Terminate').disabled).toBe(false)
  })
})
