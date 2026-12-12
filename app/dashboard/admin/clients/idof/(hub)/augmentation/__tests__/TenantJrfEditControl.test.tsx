// app/dashboard/admin/clients/idof/(hub)/augmentation/__tests__/TenantJrfEditControl.test.tsx
//
// Codex review fix: the Augmentation queue mounts a table AND a card panel for
// the same report (one hidden by CSS), so two editors exist at once. Input
// state seeded once at mount let the second editor submit a stale blank
// tenant after the first had saved "BDO" — wiping it from the report and the
// linked temporary IDOF line. Every open must re-seed from the latest values.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TenantJrfEditControl from '../TenantJrfEditControl'

const actions = vi.hoisted(() => ({ setAugmentationTenantJrf: vi.fn() }))
vi.mock('../augmentation-actions', () => actions)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

afterEach(cleanup)
beforeEach(() => {
  actions.setAugmentationTenantJrf.mockReset()
  actions.setAugmentationTenantJrf.mockResolvedValue({ ok: true, tenantName: 'BDO', jrfSignedOn: null })
})

function Pair({ tenant, jrf }: { tenant: string | null; jrf: string | null }) {
  return (
    <>
      <div data-testid="table"><TenantJrfEditControl reportId="r1" currentTenantName={tenant} currentJrfSignedOn={jrf} /></div>
      <div data-testid="card"><TenantJrfEditControl reportId="r1" currentTenantName={tenant} currentJrfSignedOn={jrf} /></div>
    </>
  )
}

async function saveTenantInTable(user: ReturnType<typeof userEvent.setup>) {
  const table = screen.getByTestId('table')
  await user.click(table.querySelector('button')!)
  await user.type(table.querySelector('input[type="text"]')!, 'BDO')
  await user.click(table.querySelector('button[type="submit"]')!)
  await waitFor(() => expect(actions.setAugmentationTenantJrf).toHaveBeenCalledTimes(1))
  // the save has SETTLED once the editor closes; a late resolution would otherwise land after the test's next step
  await waitFor(() => expect(table.querySelector('input[type="text"]')).toBeNull())
}

describe('TenantJrfEditControl — two mounted instances', () => {
  it('the other instance opens with the saved tenant once props refresh', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Pair tenant={null} jrf={null} />)
    await saveTenantInTable(user)
    rerender(<Pair tenant="BDO" jrf={null} />) // router.refresh() delivers new props

    const card = screen.getByTestId('card')
    await user.click(card.querySelector('button')!)
    expect((card.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('BDO')

    await user.type(card.querySelector('input[type="date"]')!, '2026-09-20')
    await user.click(card.querySelector('button[type="submit"]')!)
    await waitFor(() => expect(actions.setAugmentationTenantJrf).toHaveBeenCalledTimes(2))
    expect(actions.setAugmentationTenantJrf).toHaveBeenLastCalledWith('r1', 'BDO', '2026-09-20')
  })

  it('the saving instance reopens with its own saved values before the refresh lands', async () => {
    const user = userEvent.setup()
    render(<Pair tenant={null} jrf={null} />)
    await saveTenantInTable(user)

    const table = screen.getByTestId('table')
    await user.click(table.querySelector('button')!)
    expect((table.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('BDO')
  })

  it('a value cleared in the other instance is not resurrected (blank → BDO → blank → reopen)', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Pair tenant={null} jrf={null} />)
    await saveTenantInTable(user)
    rerender(<Pair tenant="BDO" jrf={null} />)

    actions.setAugmentationTenantJrf.mockResolvedValueOnce({ ok: true, tenantName: null, jrfSignedOn: null })
    const card = screen.getByTestId('card')
    await user.click(card.querySelector('button')!)
    await user.clear(card.querySelector('input[type="text"]')!)
    await user.click(card.querySelector('button[type="submit"]')!)
    await waitFor(() => expect(actions.setAugmentationTenantJrf).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(card.querySelector('input[type="text"]')).toBeNull()) // the clear has settled
    rerender(<Pair tenant={null} jrf={null} />)

    const table = screen.getByTestId('table')
    await user.click(table.querySelector('button')!)
    expect((table.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('')
  })

  it('cancel discards typed text; the next open shows the current value', async () => {
    const user = userEvent.setup()
    render(<Pair tenant="Anytime Fitness" jrf={null} />)
    const card = screen.getByTestId('card')
    await user.click(card.querySelector('button')!)
    const input = card.querySelector('input[type="text"]') as HTMLInputElement
    await user.clear(input)
    await user.type(input, 'typo')
    await user.keyboard('{Escape}')
    await user.click(card.querySelector('button')!)
    expect((card.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('Anytime Fitness')
  })
})

// Follow-ups (20260925100000): the "✓ Saved" checkmark persisted forever, and
// Cancel/Escape stayed live while a save was still in flight (a second click
// mid-save could reopen with stale values, or Escape could abandon the form
// while the write kept going underneath it).
//
// NOTE on approach: `vi.useFakeTimers()` combined with a `userEvent`-driven
// click hangs indefinitely in this suite's jsdom project (reproduced even
// with `delay: null` / a minimal `toFake` list / `advanceTimers` — a plain
// `fireEvent.click` is unaffected, so the culprit lives inside userEvent's
// own async event pipeline, not this component). Spying on
// `setTimeout`/`clearTimeout` with REAL timers gets the same coverage
// (proves the ~3s delay, and that firing/unmounting behaves) without that
// hang.
describe('TenantJrfEditControl — saved indicator auto-clears', () => {
  it('schedules a ~3s auto-clear after a save; firing it hides the checkmark', async () => {
    const user = userEvent.setup()
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
    render(<TenantJrfEditControl reportId="r1" currentTenantName={null} currentJrfSignedOn={null} />)

    await user.click(screen.getByRole('button', { name: /edit tenant/i }))
    await user.type(screen.getByPlaceholderText('e.g. BDO'), 'BDO')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.setAugmentationTenantJrf).toHaveBeenCalledTimes(1))
    // the action is only CALLED here; the checkmark and its 3 s timer (set in an effect) follow once it resolves
    expect(await screen.findByText('✓ Saved')).toBeInTheDocument()
    await waitFor(() => expect(setTimeoutSpy.mock.calls.find((c) => c[1] === 3000)).toBeTruthy())

    const scheduled = setTimeoutSpy.mock.calls.find((c) => c[1] === 3000)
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
      <TenantJrfEditControl reportId="r1" currentTenantName={null} currentJrfSignedOn={null} />,
    )
    await user.click(screen.getByRole('button', { name: /edit tenant/i }))
    await user.type(screen.getByPlaceholderText('e.g. BDO'), 'BDO')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.setAugmentationTenantJrf).toHaveBeenCalledTimes(1))
    // unmount only once the auto-clear timer actually exists, otherwise there is nothing for unmount to clear
    await waitFor(() => expect(setTimeoutSpy.mock.calls.find((c) => c[1] === 3000)).toBeTruthy())

    expect(() => unmount()).not.toThrow()
    expect(clearTimeoutSpy).toHaveBeenCalled()

    setTimeoutSpy.mockRestore()
    clearTimeoutSpy.mockRestore()
  })
})

describe('TenantJrfEditControl — Cancel + Escape are inert while saving', () => {
  it('disables the Cancel button while the save is pending', async () => {
    let resolveAction: (v: { ok: true; tenantName: string | null; jrfSignedOn: string | null }) => void
      = () => {}
    actions.setAugmentationTenantJrf.mockImplementation(
      () => new Promise((res) => { resolveAction = res }),
    )
    const user = userEvent.setup()
    render(<TenantJrfEditControl reportId="r1" currentTenantName={null} currentJrfSignedOn={null} />)

    await user.click(screen.getByRole('button', { name: /edit tenant/i }))
    await user.type(screen.getByPlaceholderText('e.g. BDO'), 'BDO')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    resolveAction({ ok: true, tenantName: 'BDO', jrfSignedOn: null })
    await waitFor(() => expect(screen.queryByPlaceholderText('e.g. BDO')).not.toBeInTheDocument())
  })

  it('Escape does not close the editor while the save is pending', async () => {
    let resolveAction: (v: { ok: true; tenantName: string | null; jrfSignedOn: string | null }) => void
      = () => {}
    actions.setAugmentationTenantJrf.mockImplementation(
      () => new Promise((res) => { resolveAction = res }),
    )
    const user = userEvent.setup()
    render(<TenantJrfEditControl reportId="r1" currentTenantName={null} currentJrfSignedOn={null} />)

    await user.click(screen.getByRole('button', { name: /edit tenant/i }))
    await user.type(screen.getByPlaceholderText('e.g. BDO'), 'BDO')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await user.keyboard('{Escape}')
    // Still open — the editor's own inputs are still in the document.
    expect(screen.getByPlaceholderText('e.g. BDO')).toBeInTheDocument()

    resolveAction({ ok: true, tenantName: 'BDO', jrfSignedOn: null })
    await waitFor(() => expect(screen.queryByPlaceholderText('e.g. BDO')).not.toBeInTheDocument())
  })
})
