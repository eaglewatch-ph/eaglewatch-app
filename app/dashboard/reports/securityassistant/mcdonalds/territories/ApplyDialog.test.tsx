// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import type { ApplyOutcome } from '@/lib/sa-territories/apply'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const actions = vi.hoisted(() => ({ previewApply: vi.fn(), applyProposal: vi.fn() }))
vi.mock('./apply-actions', () => actions)

import ApplyDialog, { blockReasons, groupByIncomingSa, type ApplyBlockers, type ApplyDialogProps } from './ApplyDialog'

const P = '22222222-2222-4222-8222-222222222222'
const HASH = 'd41d8cd98f00b204e9800998ecf8427e'
const HASH2 = 'a41d8cd98f00b204e9800998ecf8427f'
const D1 = '11111111-1111-4111-8111-111111111111'
const D2 = '11111111-1111-4111-8111-111111111112'
const D3 = '11111111-1111-4111-8111-111111111113'
const ANA = '33333333-3333-4333-8333-333333333331'
const BEN = '33333333-3333-4333-8333-333333333332'

const OK: ApplyBlockers = { moves: 3, stale: 0, unresolved: 0, unavailable: 0, needsReview: 0, ineligible: 0 }

const preview = (over: Partial<Extract<ApplyOutcome, { kind: 'preview' }>> = {}): { ok: true; data: ApplyOutcome } => ({
  ok: true,
  data: {
    kind: 'preview',
    diffHash: HASH,
    changes: [
      { detachmentId: D1, storeName: 'Alpha Store', storeCode: 'A1', fromEmployeeId: ANA, fromName: 'Ana Reyes', toEmployeeId: BEN, toName: 'Ben Cruz' },
      { detachmentId: D2, storeName: 'Beta Store', storeCode: null, fromEmployeeId: null, fromName: null, toEmployeeId: BEN, toName: 'Ben Cruz' },
    ],
    alreadyInPlace: [{ detachmentId: D3, storeName: 'Gamma Store', storeCode: 'G3' }],
    ...over,
  },
})
const applied = (alreadyApplied = false): { ok: true; data: ApplyOutcome } => ({
  ok: true,
  data: { kind: 'applied', alreadyApplied, result: { storesChanged: 2, storesAlreadyInPlace: 1, diffHash: HASH } },
})

const onApplied = vi.fn()
const onOpenChange = vi.fn()

function Harness({ startOpen = true, ...props }: Partial<ApplyDialogProps> & { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Apply…
      </button>
      <ApplyDialog
        open={open}
        onOpenChange={(o) => {
          onOpenChange(o)
          setOpen(o)
        }}
        proposalId={P}
        proposalName="Q1 shuffle"
        blockers={OK}
        onApplied={onApplied}
        {...props}
      />
    </>
  )
}

beforeEach(() => {
  actions.previewApply.mockReset().mockResolvedValue(preview())
  actions.applyProposal.mockReset().mockResolvedValue(applied())
  onApplied.mockReset()
  onOpenChange.mockReset()
  refresh.mockReset()
  toast.error.mockReset()
  stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.restoreAllMocks()
})

const text = async () => (await dialog()).textContent ?? ''

describe('blocked', () => {
  it('lists every reason, disables Apply and never calls the server', async () => {
    render(
      <Harness blockers={{ moves: 5, stale: 2, unresolved: 1, unavailable: 1, needsReview: 1, ineligible: 1 }} />,
    )
    const d = await dialog()
    const blocked = within(d).getByTestId('apply-blocked')
    expect(blocked.textContent).toMatch(/2 moves are stale/)
    expect(blocked.textContent).toMatch(/1 move names an SA who is not in the app yet/)
    expect(blocked.textContent).toMatch(/inconsistent SA assignment/)
    expect(blocked.textContent).toMatch(/no longer active/)
    expect(blocked.textContent).toMatch(/no longer an active McDonald's store/)
    expect(await dialogBtn('Apply')).toBeDisabled()
    expect(actions.previewApply).not.toHaveBeenCalled()
    expect(actions.applyProposal).not.toHaveBeenCalled()
  })

  it('a proposal with no moves is blocked too', async () => {
    render(<Harness blockers={{ ...OK, moves: 0 }} />)
    expect(await text()).toMatch(/no moves yet/)
    expect(await dialogBtn('Apply')).toBeDisabled()
  })

  it('blockReasons is empty when nothing blocks', () => {
    expect(blockReasons(OK)).toEqual([])
  })
})

describe('the diff', () => {
  it('disables Apply while the dry run is out, then shows the changes grouped by SA', async () => {
    const d = deferred<unknown>()
    actions.previewApply.mockReturnValue(d.promise)
    render(<Harness />)
    expect(await text()).toMatch(/Checking exactly what would change/)
    expect(await dialogBtn('Apply')).toBeDisabled()
    expect(actions.previewApply).toHaveBeenCalledWith({ proposalId: P })

    await act(async () => d.resolve(preview()))
    const root = await screen.findByTestId('apply-preview')
    expect(within(root).getByTestId('apply-summary').textContent).toMatch(/2 stores change SA; 1 store is already in place/)
    const groups = within(root).getAllByTestId('apply-group')
    expect(groups).toHaveLength(1)
    expect(groups[0].textContent).toContain('Ben Cruz takes 2 stores')
    expect(groups[0].textContent).toContain('Alpha Store (A1) from Ana Reyes')
    expect(groups[0].textContent).toContain('Beta Store had no SA')
    expect(within(root).getByTestId('apply-leaving').textContent).toMatch(/Ana Reyes \(1\)/)
    expect(within(root).getByTestId('apply-leaving').textContent).toMatch(/1 store had no SA/)
    expect(within(root).getByTestId('apply-in-place').textContent).toContain('Gamma Store (G3)')
    expect(await dialogBtn('Apply 2 changes')).toBeEnabled()
  })

  it('states the DMC consequence in plain words', async () => {
    render(<Harness />)
    const c = await screen.findByTestId('apply-consequence')
    expect(c.textContent).toMatch(/takes effect immediately/)
    expect(c.textContent).toMatch(/still open/)
    expect(c.textContent).toMatch(/loses access to that store’s earlier work dates/)
    expect(c.textContent).toMatch(/Closed\s+periods stay closed for non-admins/)
    expect(c.textContent).toMatch(/head-SA exceptions/)
  })

  it('groups by the incoming SA, A to Z', () => {
    const base = preview().data as Extract<ApplyOutcome, { kind: 'preview' }>
    const groups = groupByIncomingSa([
      { ...base.changes[0], toEmployeeId: 'z', toName: 'Zed', storeName: 'B' },
      { ...base.changes[1], toEmployeeId: 'a', toName: 'Abe', storeName: 'Q' },
      { ...base.changes[0], detachmentId: D3, toEmployeeId: 'a', toName: 'Abe', storeName: 'C' },
    ])
    expect(groups.map((g) => [g.name, g.changes.map((c) => c.storeName)])).toEqual([
      ['Abe', ['C', 'Q']],
      ['Zed', ['B']],
    ])
  })

  it('nothing to change: the summary says so and the button reads "Mark as applied"', async () => {
    actions.previewApply.mockResolvedValue(preview({ changes: [] }))
    render(<Harness />)
    expect((await screen.findByTestId('apply-summary')).textContent).toMatch(/No store changes SA/)
    expect(await dialogBtn('Mark as applied')).toBeEnabled()
  })
})

describe('confirming', () => {
  it('sends the hash it was shown, reports the counts and closes', async () => {
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    await waitFor(() => expect(onApplied).toHaveBeenCalled())
    expect(actions.applyProposal).toHaveBeenCalledWith({ proposalId: P, expectedDiffHash: HASH })
    expect(onApplied).toHaveBeenCalledWith({
      proposalId: P,
      counts: { storesChanged: 2, storesAlreadyInPlace: 1, diffHash: HASH },
      alreadyApplied: false,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it('shows "Applying…" and ignores Cancel while the real run is out', async () => {
    const d = deferred<unknown>()
    actions.applyProposal.mockReturnValue(d.promise)
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    expect(await dialogBtn('Applying…')).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    await act(async () => d.resolve(applied()))
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
  })

  it('an already-applied proposal found by the dry run goes straight to the success path', async () => {
    actions.previewApply.mockResolvedValue(applied(true))
    render(<Harness />)
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(onApplied.mock.calls[0][0]).toMatchObject({ alreadyApplied: true })
    expect(actions.applyProposal).not.toHaveBeenCalled()
  })

  it('diff_changed: says the list moved, keeps Apply off, and Review again re-runs the dry run with the new hash', async () => {
    actions.applyProposal.mockResolvedValueOnce({ ok: true, data: { kind: 'diff_changed', diffHash: HASH2 } })
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    const changed = await screen.findByTestId('apply-changed')
    expect(changed.textContent).toMatch(/moved since you last looked/)
    expect(await dialogBtn('Apply')).toBeDisabled()
    expect(onApplied).not.toHaveBeenCalled()

    actions.previewApply.mockResolvedValue(preview({ diffHash: HASH2 }))
    fireEvent.click(within(changed).getByRole('button', { name: 'Review again' }))
    await screen.findByTestId('apply-preview')
    expect(actions.previewApply).toHaveBeenCalledTimes(2)
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(actions.applyProposal).toHaveBeenLastCalledWith({ proposalId: P, expectedDiffHash: HASH2 })
  })
})

describe('refusals and other answers', () => {
  it('lists each refused store with a fixed sentence and no Apply', async () => {
    actions.previewApply.mockResolvedValue({
      ok: true,
      data: {
        kind: 'refused',
        refusals: [
          { detachmentId: D1, storeName: 'Alpha Store', storeCode: 'A1', code: 'conflict', currentEmployeeIds: [ANA], baseEmployeeIds: [] },
          { detachmentId: D2, storeName: 'Beta Store', storeCode: null, code: 'terminated_store', currentEmployeeIds: [], baseEmployeeIds: [] },
        ],
      },
    })
    render(<Harness />)
    const root = await screen.findByTestId('apply-refused')
    expect(root.textContent).toMatch(/Nothing was applied. 2 stores cannot be changed right now/)
    const lines = within(root).getAllByTestId('apply-refusal')
    expect(lines[0].textContent).toContain('Alpha Store (A1)')
    expect(lines[0].textContent).toMatch(/changed after the move was saved/)
    expect(lines[1].textContent).toMatch(/Beta Store.*terminated/)
    expect(await dialogBtn('Apply')).toBeDisabled()
    expect(within(root).getByRole('button', { name: 'Review again' })).toBeTruthy()
  })

  it('refusals on the real run replace the confirm with the list (nothing was written)', async () => {
    actions.applyProposal.mockResolvedValue({
      ok: true,
      data: {
        kind: 'refused',
        refusals: [{ detachmentId: D1, storeName: 'Alpha Store', storeCode: null, code: 'inactive_target', currentEmployeeIds: [], baseEmployeeIds: [] }],
      },
    })
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    expect((await screen.findByTestId('apply-refused')).textContent).toMatch(/no longer an active SA/)
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('busy: asks to wait and offers Review again', async () => {
    actions.previewApply.mockResolvedValue({ ok: true, data: { kind: 'busy' } })
    render(<Harness />)
    const root = await screen.findByTestId('apply-busy')
    expect(root.textContent).toMatch(/in progress/)
    expect(within(root).getByRole('button', { name: 'Review again' })).toBeTruthy()
    expect(await dialogBtn('Apply')).toBeDisabled()
  })

  it.each([
    ['discarded', /discarded/],
    ['not_found', /no longer exists/],
  ])('%s: explains and offers no Apply', async (kind, re) => {
    actions.previewApply.mockResolvedValue({ ok: true, data: { kind } })
    render(<Harness />)
    expect((await screen.findByTestId('apply-gone')).textContent).toMatch(re)
    expect(await dialogBtn('Apply')).toBeDisabled()
  })

  it('a server error shows its fixed sentence, and Review again retries', async () => {
    actions.previewApply.mockResolvedValueOnce({ error: 'Could not check the changes. Please try again.' })
    render(<Harness />)
    const root = await screen.findByTestId('apply-error')
    expect(root.textContent).toContain('Could not check the changes. Please try again.')
    fireEvent.click(within(root).getByRole('button', { name: 'Review again' }))
    await screen.findByTestId('apply-preview')
  })

  it('a rejected dry-run call shows fixed text and no exception text', async () => {
    actions.previewApply.mockRejectedValueOnce(new Error('secret stack'))
    render(<Harness />)
    const root = await screen.findByTestId('apply-error')
    expect(root.textContent).toMatch(/Checking the changes failed/)
    expect(root.textContent).not.toContain('secret')
  })

  it('a rejected real run says it may already be applied and refreshes the page', async () => {
    actions.applyProposal.mockRejectedValueOnce(new Error('boom'))
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    const root = await screen.findByTestId('apply-error')
    expect(root.textContent).toMatch(/It may already be applied/)
    expect(root.textContent).not.toContain('boom')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('a rejected real run with the server unreachable keeps the page as it is: no refresh, the connection toast, the "may already be applied" text stays', async () => {
    stubPing({ reachable: false })
    actions.applyProposal.mockRejectedValueOnce(new Error('boom'))
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    const root = await screen.findByTestId('apply-error')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(root.textContent).toMatch(/It may already be applied/)
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('a signed-out dry run shows the signed-out note', async () => {
    actions.previewApply.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<Harness />)
    const root = await screen.findByTestId('apply-error')
    expect(root.textContent).toContain(SIGNED_OUT_NOTE)
  })

  it('a signed-out real run shows the signed-out note and does not refresh (a signed-out refresh would redirect to /login)', async () => {
    actions.applyProposal.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    const root = await screen.findByTestId('apply-error')
    expect(root.textContent).toContain(SIGNED_OUT_NOTE)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('a redirect from the server action is swallowed (the framework navigates)', async () => {
    actions.applyProposal.mockRejectedValueOnce(nextRedirect())
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    await clickWhenEnabled(confirmBtn('Apply 2 changes'))
    await waitFor(() => expect(actions.applyProposal).toHaveBeenCalled())
    expect(screen.queryByTestId('apply-error')).toBeNull()
  })
})

describe('keyboard and focus', () => {
  it('Escape closes it without applying, and focus returns to the opener', async () => {
    // jsdom has no layout, so every element reports no client rects and cannot "take focus" (lib/ui/focus-fallback.ts).
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    render(<Harness startOpen={false} />)
    const opener = screen.getByRole('button', { name: 'Apply…' })
    opener.focus()
    fireEvent.click(opener)
    await screen.findByTestId('apply-preview')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(actions.applyProposal).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('Cancel closes it, and reopening runs a fresh dry run', async () => {
    render(<Harness />)
    await screen.findByTestId('apply-preview')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Apply…' }))
    await screen.findByTestId('apply-preview')
    expect(actions.previewApply).toHaveBeenCalledTimes(2)
  })

  it('a dry run that lands after the dialog was closed is ignored', async () => {
    const d = deferred<unknown>()
    actions.previewApply.mockReturnValue(d.promise)
    render(<Harness />)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => d.resolve(applied(true)))
    expect(onApplied).not.toHaveBeenCalled()
  })
})
