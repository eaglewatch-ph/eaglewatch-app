import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import MinYearsBulkDialog from '../MinYearsBulkDialog'
import { DEFAULT_BULK_CONFIRM_THRESHOLD, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'

function setup(over: Partial<React.ComponentProps<typeof MinYearsBulkDialog>> = {}) {
  const props = {
    open: true,
    selection: { mode: 'ids', ids: ['a', 'b'] } as BulkSelection,
    capturedCount: 2, filterSummary: 'all', recount: vi.fn(async () => 2),
    onApply: vi.fn(async () => ({ ok: true as const, applied: 2 })), onResult: vi.fn(), onCancel: vi.fn(), ...over,
  }
  render(<MinYearsBulkDialog {...props} />)
  return props
}

describe('MinYearsBulkDialog recount', () => {
  it('filter mode: hands the whole selection to the server and uses its number as-is (no subtraction)', async () => {
    const sel: BulkSelection = { mode: 'filter', filter: {} as never, excludedIds: ['x'] }
    const recount = vi.fn(async () => 10)
    setup({ selection: sel, capturedCount: 3, recount })
    expect(await screen.findByText('Set minimum experience for 10 detachments')).toBeTruthy()
    expect(recount).toHaveBeenCalledWith(sel)
  })
  it('stale exclusion: server says 26 -> typed gate required (not 25)', async () => {
    const n = DEFAULT_BULK_CONFIRM_THRESHOLD + 1
    setup({ selection: { mode: 'filter', filter: {} as never, excludedIds: ['gone'] }, capturedCount: 3, recount: vi.fn(async () => n) })
    expect(await screen.findByText(`Set minimum experience for ${n} detachments`)).toBeTruthy()
    expect(screen.getByLabelText(`Type ${n} to confirm`)).toBeTruthy()
  })
  it('ids mode never recounts', () => {
    const p = setup()
    expect(p.recount).not.toHaveBeenCalled()
    expect(screen.getByText('Set minimum experience for 2 detachments')).toBeTruthy()
  })
})

describe('MinYearsBulkDialog: a failed recount fails closed', () => {
  it('rejected recount: alert + Apply disabled (captured 25 is under the gate); Retry -> 26 applies the typed gate', async () => {
    const n = DEFAULT_BULK_CONFIRM_THRESHOLD + 1
    const recount = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(n)
    const sel: BulkSelection = { mode: 'filter', filter: {} as never, excludedIds: ['x'] }
    setup({ selection: sel, capturedCount: DEFAULT_BULK_CONFIRM_THRESHOLD, recount })
    fireEvent.change(screen.getByLabelText('Minimum years of experience'), { target: { value: '2' } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn.t recount the selection — try again\./)
    const apply = screen.getByRole('button', { name: 'Set min. exp.' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const typed = await screen.findByLabelText(`Type ${n} to confirm`)
    expect(recount).toHaveBeenCalledTimes(2)
    expect(recount).toHaveBeenLastCalledWith(sel)
    expect((screen.getByLabelText('Minimum years of experience') as HTMLInputElement).value).toBe('2')
    expect(apply.disabled).toBe(true)
    fireEvent.change(typed, { target: { value: String(n) } })
    expect(apply.disabled).toBe(false)
  })
})
