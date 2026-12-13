// __tests__/components/admin/queue-page/BulkActionBar.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import BulkActionBar from '@/components/admin/queue-page/BulkActionBar'
import type { BulkSelection, BulkProgress } from '@/components/admin/queue-page/bulk-selection'

const idsSel: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

describe('BulkActionBar — ids-mode (regression)', () => {
  it('runs a no-reason action directly with the ids selection', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true })
    const onClear = vi.fn()
    render(
      <BulkActionBar
        count={2} selection={idsSel} selectionMode="ids" kinds={['guard']}
        actions={[{ label: 'Acknowledge', tone: 'primary', onBulk }]}
        onClear={onClear}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalledWith({ mode: 'ids', ids: ['a', 'b'] }, undefined))
    await waitFor(() => expect(onClear).toHaveBeenCalled())
  })

  it('opens the inline reason prompt for a requiresReason action', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true })
    render(
      <BulkActionBar
        count={2} selection={idsSel} selectionMode="ids" kinds={['guard']}
        actions={[{ label: 'Flag', tone: 'warning', requiresReason: true, onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Flag' }))
    const textarea = await screen.findByPlaceholderText(/applies to all selected rows/i)
    fireEvent.change(textarea, { target: { value: 'why' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalledWith({ mode: 'ids', ids: ['a', 'b'] }, 'why'))
  })

  it('shows the error string when a result is not ok', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: false, error: 'nope' })
    render(
      <BulkActionBar
        count={2} selection={idsSel} selectionMode="ids" kinds={['guard']}
        actions={[{ label: 'Acknowledge', tone: 'primary', onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    expect(await screen.findByText('nope')).toBeTruthy()
  })

  it('disables an action with an incompatible kind', () => {
    render(
      <BulkActionBar
        count={2} selection={idsSel} selectionMode="ids" kinds={['transfer']}
        actions={[{ label: 'Print AOs', tone: 'neutral', incompatibleKinds: ['transfer'], onBulk: vi.fn() }]}
        onClear={() => {}}
      />,
    )
    expect((screen.getByRole('button', { name: 'Print AOs' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('BulkActionBar — filter-mode', () => {
  const filterSel: BulkSelection = { mode: 'filter', filter: { status: 'active' }, excludedIds: [] }
  const sam = { totalMatching: 1860, filter: { status: 'active' }, filterSummary: 'Active', noun: 'guard', confirmThreshold: 25 }

  it('routes through the confirm dialog (typed gate) instead of running directly', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true })
    render(
      <BulkActionBar
        count={1860} selection={filterSel} selectionMode="filter" kinds={['guard']}
        actions={[{ label: 'Set to Resigned', tone: 'warning', onBulk }]}
        selectAllMatching={sam}
        onClear={() => {}}
      />,
    )
    // The bar button opens the confirm dialog; onBulk must NOT fire yet.
    fireEvent.click(screen.getByRole('button', { name: 'Set to Resigned' }))
    expect(onBulk).not.toHaveBeenCalled()
    // Large set (1860 > 25) → typed-count gate.
    fireEvent.change(await screen.findByLabelText(/type 1860 to confirm/i), { target: { value: '1860' } })
    // Two buttons share the label now (bar + dialog confirm); click the dialog's (last).
    const confirms = screen.getAllByRole('button', { name: 'Set to Resigned' })
    fireEvent.click(confirms[confirms.length - 1])
    await waitFor(() => expect(onBulk).toHaveBeenCalledWith({ mode: 'filter', filter: { status: 'active' }, excludedIds: [] }, undefined))
  })

  it('opens the result dialog when the result reports skipped rows', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true, applied: 1, skipped: [{ id: 'x', reason: 'terminal' }] })
    render(
      <BulkActionBar
        count={2} selection={{ mode: 'filter', filter: {}, excludedIds: [] }} selectionMode="filter" kinds={['guard']}
        actions={[{ label: 'Apply', tone: 'primary', onBulk }]}
        selectAllMatching={{ ...sam, confirmThreshold: 25 }}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    // count(2) ≤ threshold(25) → no typed gate; confirm immediately (dialog's confirm = last match).
    const confirms = await screen.findAllByRole('button', { name: 'Apply' })
    fireEvent.click(confirms[confirms.length - 1])
    expect(await screen.findByText(/Skipped 1/)).toBeTruthy()
  })

  it('opens the result dialog when the result reports only warnings (no skipped)', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true, applied: 0, warnings: [{ id: 'x', reason: 'status did not change' }] })
    render(
      <BulkActionBar
        count={2} selection={{ mode: 'filter', filter: {}, excludedIds: [] }} selectionMode="filter" kinds={['guard']}
        actions={[{ label: 'Apply', tone: 'primary', onBulk }]}
        selectAllMatching={{ ...sam, confirmThreshold: 25 }}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    const confirms = await screen.findAllByRole('button', { name: 'Apply' })
    fireEvent.click(confirms[confirms.length - 1])
    expect(await screen.findByText(/Needs review 1/)).toBeTruthy()
  })
})

describe('BulkActionBar — progress readout (opt-in via onBulk\'s 3rd arg)', () => {
  const sel: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

  it('shows "<progressLabel> done / total…" in the status region while a run reports progress, then clears', async () => {
    let finish!: (r: { ok: true }) => void
    let report!: (done: number, total: number) => void
    const onBulk = vi.fn((_s: BulkSelection, _r: string | undefined, progress?: (d: number, t: number) => void) => {
      report = progress!
      return new Promise<{ ok: true }>((res) => { finish = res })
    })
    const onClear = vi.fn()
    render(
      <BulkActionBar
        count={2} selection={sel} selectionMode="ids" kinds={['x']}
        actions={[{ label: 'Approve', tone: 'primary', progressLabel: 'Approving', onBulk }]}
        onClear={onClear}
      />,
    )
    expect(screen.getByRole('status').textContent).toBe('2 selected')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalled())
    // Nothing reported yet → the normal count stays.
    expect(screen.getByRole('status').textContent).toBe('2 selected')

    await act(async () => { report(60, 240) })
    expect(screen.getByRole('status').textContent).toBe('Approving 60 / 240…')
    // Clear is locked mid-run so the final error/result can't be orphaned.
    expect((screen.getByRole('button', { name: 'Clear' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => { report(240, 240) })
    expect(screen.getByRole('status').textContent).toBe('Approving 240 / 240…')

    await act(async () => { finish({ ok: true }) })
    await waitFor(() => expect(onClear).toHaveBeenCalled())
    expect(screen.getByRole('status').textContent).toBe('2 selected')
  })

  it('an action that never reports progress renders exactly as before (Clear stays enabled while busy)', async () => {
    let finish!: (r: { ok: true }) => void
    const onBulk = vi.fn(() => new Promise<{ ok: true }>((res) => { finish = res }))
    render(
      <BulkActionBar
        count={2} selection={sel} selectionMode="ids" kinds={['x']}
        actions={[{ label: 'Acknowledge', tone: 'primary', onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalled())
    expect(screen.getByRole('status').textContent).toBe('2 selected')
    expect((screen.getByRole('button', { name: 'Clear' }) as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { finish({ ok: true }) })
  })

  it('a failed run drops the progress text and shows the error', async () => {
    const onBulk = vi.fn(async (_s: BulkSelection, _r: string | undefined, progress?: (d: number, t: number) => void) => {
      progress?.(60, 130)
      return { ok: false as const, error: 'Approved 60 of 130 before: boom' }
    })
    render(
      <BulkActionBar
        count={2} selection={sel} selectionMode="ids" kinds={['x']}
        actions={[{ label: 'Approve', tone: 'primary', progressLabel: 'Approving', onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Approved 60 of 130 before: boom')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('2 selected')
    // The stop message is the only failure channel for a part-way run: it must be announced.
    expect(screen.getByRole('alert').textContent).toBe('Approved 60 of 130 before: boom')
  })
})

describe('BulkActionBar — the selection clears mid-run (filter changed) and the run fails', () => {
  it('keeps the error visible and the shell told the run is still active, instead of dropping a failure nobody saw', async () => {
    let finish!: (r: { ok: false; error: string }) => void
    const onBulk = vi.fn(() => new Promise<{ ok: false; error: string }>((r) => { finish = r }))
    const onRunActiveChange = vi.fn()
    const actions = [{ label: 'Approve', tone: 'primary' as const, onBulk }]
    const { rerender } = render(
      <BulkActionBar count={2} selection={idsSel} selectionMode="ids" kinds={['x']} actions={actions}
        onClear={() => {}} onRunActiveChange={onRunActiveChange} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    // The filter changes under the run: the selection is now empty.
    rerender(
      <BulkActionBar count={0} selection={{ mode: 'ids', ids: [] }} selectionMode="ids" kinds={[]} actions={actions}
        onClear={() => {}} onRunActiveChange={onRunActiveChange} />,
    )
    await act(async () => { finish({ ok: false, error: 'Could not approve: boom' }) })
    expect(screen.getByRole('alert').textContent).toBe('Could not approve: boom')
    // The shell unmounts the bar once this goes false: it must stay true while the error is on screen.
    expect(onRunActiveChange.mock.calls.at(-1)?.[0]).toBe(true)
  })
})

describe('BulkActionBar — "Preparing…" while a progress-reporting action sets up', () => {
  // Drives a progress-reporting action by hand and hands back its reporter.
  function mountApprove() {
    let finish!: (r: { ok: true }) => void
    let report!: BulkProgress
    const onBulk = vi.fn((_s: BulkSelection, _r: string | undefined, progress?: BulkProgress) => {
      report = progress!
      return new Promise<{ ok: true }>((res) => { finish = res })
    })
    render(
      <BulkActionBar
        count={2} selection={{ mode: 'ids', ids: ['a', 'b'] }} selectionMode="ids" kinds={['x']}
        actions={[{ label: 'Approve', tone: 'primary', progressLabel: 'Approving', onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    return { onBulk, report: () => report, finish: () => finish }
  }
  const status = () => screen.getByRole('status').textContent
  const clearBtn = () => screen.getByRole('button', { name: 'Clear' }) as HTMLButtonElement

  it('progress.preparing() shows "Preparing…" in the status region and locks Clear until the run reports real totals / ends', async () => {
    const h = mountApprove()
    await waitFor(() => expect(h.onBulk).toHaveBeenCalled())
    await act(async () => { h.report().preparing() })
    expect(status()).toBe('Preparing…')
    expect(clearBtn().disabled).toBe(true)
    await act(async () => { h.report()(0, 240) })
    expect(status()).toBe('Approving 0 / 240…')
    await act(async () => { h.finish()({ ok: true }) })
  })

  it('a real run with a total of 0 reads "Approving 0 / 0…", not "Preparing…"', async () => {
    const h = mountApprove()
    await waitFor(() => expect(h.onBulk).toHaveBeenCalled())
    await act(async () => { h.report().preparing() })
    expect(status()).toBe('Preparing…')
    await act(async () => { h.report()(0, 0) })
    expect(status()).toBe('Approving 0 / 0…')
    expect(clearBtn().disabled).toBe(true)
    await act(async () => { h.finish()({ ok: true }) })
  })

  it('a (0, 0) count alone is a running readout — only preparing() selects the setup phase', async () => {
    const h = mountApprove()
    await waitFor(() => expect(h.onBulk).toHaveBeenCalled())
    await act(async () => { h.report()(0, 0) })
    expect(status()).toBe('Approving 0 / 0…')
    await act(async () => { h.finish()({ ok: true }) })
  })
})

describe('BulkActionBar — a consumer dialog\'s Cancel keeps the selection', () => {
  const filterSel: BulkSelection = { mode: 'filter', filter: { status: 'active' }, excludedIds: ['x'] }

  it('an action resolving { ok: true, cancelled: true } does not clear, open a result panel or show an error', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true, cancelled: true })
    const onClear = vi.fn()
    render(
      <BulkActionBar
        count={99} selection={filterSel} selectionMode="filter" kinds={['x']}
        actions={[{ label: 'Set min. exp.', tone: 'neutral', customConfirm: true, onBulk }]}
        onClear={onClear} onUndo={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Set min. exp.' }))
    await waitFor(() => expect(onBulk).toHaveBeenCalled())
    await act(async () => {})
    expect(onClear).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Skipped|Needs review/)).toBeNull()
    // The bar is released (not stuck busy) and still shows the untouched selection.
    expect(screen.getByRole('status').textContent).toBe('99 selected')
    expect((screen.getByRole('button', { name: 'Set min. exp.' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an action resolving { ok: true, applied: 0 } still clears the selection (unchanged)', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true, applied: 0 })
    const onClear = vi.fn()
    render(
      <BulkActionBar
        count={99} selection={filterSel} selectionMode="filter" kinds={['x']}
        actions={[{ label: 'Set min. exp.', tone: 'neutral', customConfirm: true, onBulk }]}
        onClear={onClear}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Set min. exp.' }))
    await waitFor(() => expect(onClear).toHaveBeenCalled())
  })

  it('recountSelection gets the live selection\'s own filter, not the (possibly drifted) selectAllMatching.filter', async () => {
    const recountSelection = vi.fn().mockResolvedValue(3)
    render(
      <BulkActionBar
        count={3} selection={{ mode: 'filter', filter: { status: 'live' }, excludedIds: [] }} selectionMode="filter" kinds={['x']}
        actions={[{ label: 'Clear min. exp.', tone: 'neutral', onBulk: vi.fn().mockResolvedValue({ ok: true }) }]}
        selectAllMatching={{ totalMatching: 3, filter: { status: 'stale' }, filterSummary: 'x', recountSelection }}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clear min. exp.' }))
    await waitFor(() => expect(recountSelection).toHaveBeenCalledWith({ mode: 'filter', filter: { status: 'live' }, excludedIds: [] }))
  })

  it('filter-mode confirm dialog receives the exclusions and the consumer\'s recountSelection', async () => {
    const recountSelection = vi.fn().mockResolvedValue(30)
    render(
      <BulkActionBar
        count={99} selection={filterSel} selectionMode="filter" kinds={['x']}
        actions={[{ label: 'Clear min. exp.', tone: 'neutral', onBulk: vi.fn().mockResolvedValue({ ok: true }) }]}
        selectAllMatching={{ totalMatching: 100, filter: { status: 'active' }, filterSummary: 'Active', noun: 'detachment', recountSelection }}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clear min. exp.' }))
    await waitFor(() => expect(recountSelection).toHaveBeenCalledWith({ mode: 'filter', filter: { status: 'active' }, excludedIds: ['x'] }))
    expect(await screen.findByLabelText(/type 30 to confirm/i)).toBeTruthy()
  })
})

describe('BulkActionBar — filterModeEligibility: "server"', () => {
  const action = (over: Record<string, unknown> = {}) => [{
    label: 'Approve RBTDs', tone: 'primary' as const, incompatibleKinds: ['request_back_to_duty'], onBulk: vi.fn(), ...over,
  }]
  const filterSel: BulkSelection = { mode: 'filter', filter: {}, excludedIds: [] }
  const sam = { totalMatching: 100, filter: {}, filterSummary: 'All', noun: 'movement' }
  const disabled = () => (screen.getByRole('button', { name: 'Approve RBTDs' }) as HTMLButtonElement).disabled

  it('enabled in filter mode even though a ticked kind is incompatible; the server reports skips', () => {
    render(
      <BulkActionBar
        count={100} selection={filterSel} selectionMode="filter" kinds={['request_back_to_duty']}
        actions={action({ filterModeEligibility: 'server' })} selectAllMatching={sam} onClear={() => {}}
      />,
    )
    expect(disabled()).toBe(false)
  })

  it('still disabled in ids mode with the same kinds', () => {
    render(
      <BulkActionBar
        count={2} selection={idsSel} selectionMode="ids" kinds={['request_back_to_duty']}
        actions={action({ filterModeEligibility: 'server' })} onClear={() => {}}
      />,
    )
    expect(disabled()).toBe(true)
  })

  it('without the field, filter mode keeps the old client-side disable (other consumers unchanged)', () => {
    render(
      <BulkActionBar
        count={100} selection={filterSel} selectionMode="filter" kinds={['request_back_to_duty']}
        actions={action()} selectAllMatching={sam} onClear={() => {}}
      />,
    )
    expect(disabled()).toBe(true)
  })
})

// A bulk action that opens a window (Guard Movements → Print AOs) must be called in the click's own tick, or the
// browser's popup blocker refuses the window. Nothing between the click and `onBulk` may be awaited.
describe('BulkActionBar — onBulk is called synchronously inside the click', () => {
  it('ids mode: a no-reason action', () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true })
    render(
      <BulkActionBar
        count={2} selection={{ mode: 'ids', ids: ['a', 'b'] }} selectionMode="ids" kinds={['guard']}
        actions={[{ label: 'Print', tone: 'neutral', onBulk }]}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(onBulk).toHaveBeenCalledTimes(1)   // no await between the click and this line
  })

  it('filter mode: after the confirm dialog\'s Confirm click', async () => {
    const onBulk = vi.fn().mockResolvedValue({ ok: true })
    const sam = { totalMatching: 10, filter: { status: 'active' }, filterSummary: 'Active', noun: 'guard', confirmThreshold: 25 }
    render(
      <BulkActionBar
        count={10} selection={{ mode: 'filter', filter: { status: 'active' }, excludedIds: [] }} selectionMode="filter" kinds={['guard']}
        actions={[{ label: 'Print', tone: 'neutral', filterModeEligibility: 'server', onBulk }]}
        selectAllMatching={sam}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(onBulk).not.toHaveBeenCalled()
    // 10 ≤ 25 → no typed gate; wait for the dialog's Confirm to enable (the live recount settles), then click it
    await waitFor(() => {
      const confirms = screen.getAllByRole('button', { name: 'Print' })
      expect((confirms[confirms.length - 1] as HTMLButtonElement).disabled).toBe(false)
    })
    const confirms = screen.getAllByRole('button', { name: 'Print' })
    fireEvent.click(confirms[confirms.length - 1])
    expect(onBulk).toHaveBeenCalledTimes(1)   // no await between the Confirm click and this line
  })
})
