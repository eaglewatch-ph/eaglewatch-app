// app/dashboard/supervisors-portal/daily-reports/EndEarlyControl.test.tsx
//
// Follow-ups (20260925100000, mirroring TenantJrfEditControl.test.tsx one
// directory over): the "✓ Saved" checkmark persisted forever, and Cancel
// stayed clickable while a save was still in flight.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import EndEarlyControl from './EndEarlyControl'

const actions = vi.hoisted(() => ({ setAugmentationEndDate: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions', () => actions)

afterEach(cleanup)
beforeEach(() => {
  actions.setAugmentationEndDate.mockReset()
  actions.setAugmentationEndDate.mockResolvedValue({ ok: true })
})

// NOTE on approach: see TenantJrfEditControl.test.tsx — `vi.useFakeTimers()`
// combined with a `userEvent`-driven click hangs indefinitely in this
// suite's jsdom project, reproduced even with `delay: null`. Spying on
// `setTimeout`/`clearTimeout` with REAL timers gets the same coverage
// without that hang.
describe('EndEarlyControl — saved indicator auto-clears', () => {
  it('schedules a ~3s auto-clear after a save; firing it hides the checkmark', async () => {
    const user = userEvent.setup()
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
    render(<EndEarlyControl reportId="r1" reportDate="2026-09-01" currentEndDate={null} />)

    await user.click(screen.getByRole('button', { name: /end early/i }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.setAugmentationEndDate).toHaveBeenCalledTimes(1))
    // The action's promise settles AFTER the mock is called: wait for the checkmark itself, not
    // just the call, or the spy is read before the effect has scheduled the timer (flaky under load).
    expect(await screen.findByText('✓ Saved')).toBeInTheDocument()

    const scheduled = setTimeoutSpy.mock.calls.find((c) => c[1] === 3000)
    expect(scheduled).toBeTruthy()
    const callback = scheduled![0] as () => void
    await act(async () => { callback() })
    expect(screen.queryByText('✓ Saved')).not.toBeInTheDocument()

    setTimeoutSpy.mockRestore()
  })

  it('clears the pending auto-clear timer on unmount (no leaked timer)', async () => {
    const user = userEvent.setup()
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout')
    const { unmount } = render(
      <EndEarlyControl reportId="r1" reportDate="2026-09-01" currentEndDate={null} />,
    )
    await user.click(screen.getByRole('button', { name: /end early/i }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.setAugmentationEndDate).toHaveBeenCalledTimes(1))
    // Wait for the checkmark so the effect has armed its 3s timer before we look for it.
    await screen.findByText('✓ Saved')

    // Pin the SPECIFIC timer: any clearTimeout call would do for a bare toHaveBeenCalled (user-event
    // and React clear their own timers), so match the id the 3s auto-clear returned.
    const i = setTimeoutSpy.mock.calls.findIndex((c) => c[1] === 3000)
    expect(i).toBeGreaterThanOrEqual(0)
    const timerId = setTimeoutSpy.mock.results[i].value

    expect(() => unmount()).not.toThrow()
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerId)

    setTimeoutSpy.mockRestore()
    clearTimeoutSpy.mockRestore()
  })
})

describe('EndEarlyControl — Cancel is inert while saving', () => {
  it('disables the Cancel button while the save is pending', async () => {
    let resolveAction: (v: { ok: true }) => void = () => {}
    actions.setAugmentationEndDate.mockImplementation(
      () => new Promise((res) => { resolveAction = res }),
    )
    const user = userEvent.setup()
    render(<EndEarlyControl reportId="r1" reportDate="2026-09-01" currentEndDate={null} />)

    await user.click(screen.getByRole('button', { name: /end early/i }))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    resolveAction({ ok: true })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument())
  })
})

describe('EndEarlyControl — Escape to dismiss', () => {
  it('Escape closes the editor and discards the typed date', async () => {
    const user = userEvent.setup()
    render(<EndEarlyControl reportId="r1" reportDate="2026-09-01" currentEndDate="2026-09-10" />)
    await user.click(screen.getByRole('button', { name: /end early/i }))
    const input = document.querySelector('input[type="date"]') as HTMLInputElement
    await user.clear(input)
    await user.type(input, '2026-09-05')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /end early/i }))
    expect((document.querySelector('input[type="date"]') as HTMLInputElement).value).toBe('2026-09-10')
    expect(actions.setAugmentationEndDate).not.toHaveBeenCalled()
  })

  it('Escape is a no-op while a save is pending', async () => {
    let resolveAction: (v: { ok: true }) => void = () => {}
    actions.setAugmentationEndDate.mockImplementation(
      () => new Promise((res) => { resolveAction = res }),
    )
    const user = userEvent.setup()
    render(<EndEarlyControl reportId="r1" reportDate="2026-09-01" currentEndDate={null} />)
    await user.click(screen.getByRole('button', { name: /end early/i }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument()
    resolveAction({ ok: true })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving…' })).not.toBeInTheDocument())
  })
})
