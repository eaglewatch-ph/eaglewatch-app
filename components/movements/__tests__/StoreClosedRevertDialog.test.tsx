import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
// The prompt owner repaints a rejected choice through the REAL useSafeRefresh (only the router and the reachability probe are faked), so a
// repaint that the hook drops (an unmounted instance) cannot hide behind a mocked refresh.
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
}))

import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText } from '@/lib/ui/failure-text'
import { REVERT_REASSIGN_REJECTED_MESSAGE } from '@/lib/guard-requests/revert-reassign-announce'
import {
  ACTIVE_GUARDS_NO_STORE_HREF,
  QUEUE_ADVANCE_SETTLE_MS,
  QUIET_FAILURE,
  announceFollowUp,
  announceConfirmedRestore,
  StoreClosedPromptProvider,
  useStoreClosedPrompt,
  type StoreClosedInfo,
} from '../StoreClosedRevertDialog'

const info = (over: Partial<StoreClosedInfo> = {}): StoreClosedInfo => ({
  kind: 'revert', canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store',
  endDate: '2026-10-01', guardName: 'Juan Dela Cruz', ...over,
})
const MSG = 'Juan Dela Cruz would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'

// The original thunk: plain call refuses, the `confirmClosedStore: true` retry succeeds with a followUp.
const action = vi.fn()
let last: unknown
function Harness({ refusal }: { refusal: { error: string; storeClosed: StoreClosedInfo } }) {
  const { intercept, dialog: node } = useStoreClosedPrompt()
  const run = async (confirmClosedStore?: true): Promise<void> => {
    const res = await action(confirmClosedStore)
    if (res.ok) { announceConfirmedRestore(res); return }
    last = intercept({ ok: false, ...refusal }, () => run(true))
  }
  return (<><button onClick={() => { void run() }}>go</button>{node}</>)
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })))
  action.mockImplementation(async (confirm?: true) =>
    confirm ? { ok: true, restoredWithoutStore: true, followUp: 'Juan Dela Cruz was restored without a store — reassign them.' } : { ok: false })
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })


describe('a rejected choice: ONE breadcrumb, the fixed text and ONE repaint from the prompt owner (real useSafeRefresh)', () => {
  const reassign = vi.fn()
  function Rejecting() {
    const { intercept, dialog: node } = useStoreClosedPrompt()
    return (<><button onClick={() => { intercept({ ok: false, error: MSG, storeClosed: info() }, async () => { throw new Error('pg: secret detail') }, reassign) }}>go</button>{node}</>)
  }
  const expectRecovered = async (reassignWording = false) => {
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    const text = vi.mocked(toast.error).mock.calls[0][0]
    if (reassignWording) expect(text).toBe(REVERT_REASSIGN_REJECTED_MESSAGE) // R6-F1: the reassignment may not have been made
    else expect(text).toBe(maybeDoneText('Restoring the guard', 'restored')) // the plain restore keeps its own text
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('secret detail')
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'movements:store-closed-restore')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
  }
  it('a rejected Restore without a store', async () => {
    render(<Rejecting />)
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(await dialogBtn('Restore without a store'))
    await expectRecovered()
  })
  it('a rejected Reassign to an open store', async () => {
    reassign.mockRejectedValue(new Error('pg: secret detail'))
    render(<Rejecting />)
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    await expectRecovered(true)
  })
  it('a redirect is ignored: no breadcrumb, no refresh', async () => {
    reassign.mockRejectedValue(nextRedirect())
    render(<Rejecting />)
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    const btn = await dialogBtn('Put back and reassign')
    await waitFor(() => expect(btn).toBeEnabled())
    fireEvent.click(btn)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('R1-F3: the Reassign choice follows the status the undo restores', () => {
  const reassign = vi.fn()
  function ReassignHarness({ restoredStatus }: { restoredStatus?: string }) {
    const { intercept, dialog: node } = useStoreClosedPrompt()
    return (<><button onClick={() => { intercept({ ok: false, error: MSG, storeClosed: info(restoredStatus ? { restoredStatus } : {}) }, () => undefined, reassign) }}>go</button>{node}</>)
  }
  it.each([[undefined], ['on_duty'], ['reserve']])('status %s: the prompt offers "Reassign to an open store"', async (status) => {
    render(<ReassignHarness restoredStatus={status} />)
    fireEvent.click(screen.getByText('go'))
    expect(await dialogBtn('Reassign to an open store')).toBeTruthy()
  })
  it.each([['suspended'], ['on_sick_leave'], ['under_investigation']])('status %s: no Reassign button, only the restore-without-a-store choice', async (status) => {
    render(<ReassignHarness restoredStatus={status} />)
    fireEvent.click(screen.getByText('go'))
    const dlg = await dialog()
    expect(await dialogBtn('Restore without a store')).toBeTruthy()
    expect(within(dlg).queryByRole('button', { name: 'Reassign to an open store' })).toBeNull()
  })
})

describe('useStoreClosedPrompt', () => {
  it('opens the prompt with the shared copy and runs nothing until confirmed', async () => {
    render(<Harness refusal={{ error: MSG, storeClosed: info() }} />)
    fireEvent.click(screen.getByText('go'))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Put the guard back without a store?')
    expect(dlg).toHaveTextContent(MSG)
    expect(last).toEqual(QUIET_FAILURE)
    expect(action).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('Cancel and Escape run nothing', async () => {
    const u = userEvent.setup()
    render(<Harness refusal={{ error: MSG, storeClosed: info() }} />)
    fireEvent.click(screen.getByText('go'))
    await dialog()
    await u.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(screen.getByText('go'))
    await dialog()
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).toHaveBeenCalledTimes(2) // only the two plain first calls, never a confirm
    expect(action.mock.calls.every(([c]) => c === undefined)).toBe(true)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('confirm re-invokes with confirmClosedStore: true, then the success toast and the followUp warning with the list link', async () => {
    render(<Harness refusal={{ error: MSG, storeClosed: info() }} />)
    fireEvent.click(screen.getByText('go'))
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(action).toHaveBeenCalledWith(true))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    expect(toast.warning).toHaveBeenCalledWith(
      'Juan Dela Cruz was restored without a store — reassign them.',
      expect.objectContaining({ duration: 8000, action: expect.objectContaining({ label: 'Open the list' }) }),
    )
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a double click on confirm submits once (shows Restoring… meanwhile)', async () => {
    const slow = deferred<{ ok: true }>()
    action.mockImplementation(async (confirm?: true) => (confirm ? slow.promise : { ok: false }))
    render(<Harness refusal={{ error: MSG, storeClosed: info() }} />)
    fireEvent.click(screen.getByText('go'))
    await dialog()
    const btn = await dialogBtn('Restore without a store')
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(await dialogBtn('Restoring…')).toBeDisabled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action.mock.calls.filter(([c]) => c === true)).toHaveLength(1)
  })

  it('canConfirm false never opens the dialog: one long error toast', async () => {
    const msg = 'Juan Dela Cruz would go back to Old Store, which closed on Oct 1, 2026. Ask an admin to restore it.'
    render(<Harness refusal={{ error: msg, storeClosed: info({ canConfirm: false }) }} />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg, { duration: 10000 }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(last).toEqual(QUIET_FAILURE)
  })

  it('an apply refusal (acknowledge / flag) is a long toast only, even if canConfirm were true', async () => {
    const msg = "Old Store, which closed on Oct 1, 2026, can't take this guard. Pick an open store or cancel this movement."
    render(<Harness refusal={{ error: msg, storeClosed: info({ kind: 'apply', canConfirm: false }) }} />)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg, { duration: 10000 }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('returns null for a failure without storeClosed (the caller keeps its own error handling)', () => {
    let out: unknown = 'unset'
    function H() { const { intercept } = useStoreClosedPrompt(); out = intercept({ ok: false, error: 'boom' }, () => undefined); return null }
    render(<H />)
    expect(out).toBeNull()
  })
})

describe('announceFollowUp', () => {
  it('toasts nothing without a followUp; with one the list link rides along ONLY when the server said the guard is store-less', () => {
    announceFollowUp(undefined)
    expect(toast.warning).not.toHaveBeenCalled()
    announceFollowUp('x', true)
    const opts = toast.warning.mock.calls[0][1] as { action: { onClick: () => void } }
    expect(opts.action).toBeTruthy()
    expect(ACTIVE_GUARDS_NO_STORE_HREF).toBe('/dashboard/admin/anomalies/active-guards-no-store')
  })

  it('R1-F1: a warning about anything else (a record that could not be restored, a linked request not reversed) has no list link', () => {
    announceFollowUp('The request was cancelled, but the record could not be restored.')
    announceFollowUp('y', false)
    for (const call of toast.warning.mock.calls) expect(call[1]).not.toHaveProperty('action')
  })
})

describe('announceConfirmedRestore (R1-F1: the toast follows what the server did, not what the client sent)', () => {
  it('server restored the guard without a store: that success toast, then the warning with the list link', () => {
    announceConfirmedRestore({ followUp: 'f', restoredWithoutStore: true }, 'Request cancelled.')
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    expect(toast.warning).toHaveBeenCalledWith('f', expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) }))
  })

  it('the store reopened between the prompt and Confirm (no discriminator): the caller\'s normal success, never "without a store"', () => {
    announceConfirmedRestore({}, 'Request cancelled.')
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Request cancelled.')
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('the restore came back could-not-be-restored: the warning stands alone, no "without a store" success, no list link', () => {
    announceConfirmedRestore({ followUp: "The request was cancelled, but Juan's record could not be restored. Open the guard and check their status and store." })
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.warning.mock.calls[0][1]).not.toHaveProperty('action')
  })
})

describe('StoreClosedPromptProvider (R1-B2: a surviving owner for the prompt)', () => {
  // The row that called intercept is unmounted (an optimistic move pulled it out of its section) BEFORE the refusal arrives.
  function Row({ reply }: { reply: Promise<{ ok: false; error: string; storeClosed: StoreClosedInfo }> }) {
    const { intercept, dialog: own } = useStoreClosedPrompt()
    return (<><button onClick={() => { void reply.then((r) => intercept(r, () => action(true))) }}>row-go</button>{own}</>)
  }
  function Queue({ showRow, reply }: { showRow: boolean; reply: Promise<{ ok: false; error: string; storeClosed: StoreClosedInfo }> }) {
    const owner = useStoreClosedPrompt()
    return (
      <StoreClosedPromptProvider value={owner}>
        {showRow ? <Row reply={reply} /> : null}
        {owner.dialog}
      </StoreClosedPromptProvider>
    )
  }

  it('the prompt still opens when the row is gone before the reply resolves, and Confirm re-runs the action', async () => {
    const reply = deferred<{ ok: false; error: string; storeClosed: StoreClosedInfo }>()
    const { rerender } = render(<Queue showRow reply={reply.promise} />)
    fireEvent.click(screen.getByText('row-go'))
    rerender(<Queue showRow={false} reply={reply.promise} />)   // the optimistic move unmounts the row
    expect(screen.queryByText('row-go')).toBeNull()
    reply.resolve({ ok: false, error: MSG, storeClosed: info() })
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(MSG)
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(action).toHaveBeenCalledWith(true))
  })

  it('exactly ONE dialog mounts (the row\'s own hook returns no dialog under a provider)', async () => {
    const reply = Promise.resolve({ ok: false as const, error: MSG, storeClosed: info() })
    render(<Queue showRow reply={reply} />)
    fireEvent.click(screen.getByText('row-go'))
    await dialog()
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
  })
})

describe('R2-F1: overlapping refusals share one owner without losing or crossing each other', () => {
  const MSG_A = 'Guard A would go back to Old Store, which closed on Oct 1, 2026.'
  const MSG_B = 'Guard B would go back to Other Store, which closed on Oct 2, 2026.'
  const runA = vi.fn()
  const runB = vi.fn()
  function Two() {
    const owner = useStoreClosedPrompt()
    return (
      <StoreClosedPromptProvider value={owner}>
        <Rows />
        {owner.dialog}
      </StoreClosedPromptProvider>
    )
  }
  function Rows() {
    const { intercept } = useStoreClosedPrompt()
    return (
      <>
        <button onClick={() => { intercept({ ok: false, error: MSG_A, storeClosed: info({ guardName: 'Guard A' }) }, runA) }}>refuse-A</button>
        <button onClick={() => { intercept({ ok: false, error: MSG_B, storeClosed: info({ guardName: 'Guard B' }) }, runB) }}>refuse-B</button>
      </>
    )
  }
  beforeEach(() => { runA.mockReset().mockResolvedValue(undefined); runB.mockReset().mockResolvedValue(undefined) })

  it('A then B while A\'s prompt is open: A stays on screen and restores A; B then gets its own prompt and restores B (never swapped)', async () => {
    render(<Two />)
    fireEvent.click(screen.getByText('refuse-A'))
    expect(await dialog()).toHaveTextContent(MSG_A)
    fireEvent.click(screen.getByText('refuse-B'))
    expect(await dialog()).toHaveTextContent(MSG_A)            // not replaced under the admin's hands
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(runA).toHaveBeenCalledTimes(1))
    expect(runB).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B))
    await clickWhenEnabled(confirmBtn('Restore without a store'))   // B's buttons settle for QUEUE_ADVANCE_SETTLE_MS first
    await waitFor(() => expect(runB).toHaveBeenCalledTimes(1))
    expect(runA).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('B\'s refusal arrives while A\'s confirmed retry is in flight: it is not cleared when A finishes, B then gets its prompt', async () => {
    const slow = deferred<undefined>()
    runA.mockImplementation(() => slow.promise)
    render(<Two />)
    fireEvent.click(screen.getByText('refuse-A'))
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await dialogBtn('Restoring…')
    fireEvent.click(screen.getByText('refuse-B'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_A) // still A's, pending
    slow.resolve(undefined)
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B))
    expect(runB).not.toHaveBeenCalled()
    await clickWhenEnabled(confirmBtn('Restore without a store'))
    await waitFor(() => expect(runB).toHaveBeenCalledTimes(1))
    expect(runA).toHaveBeenCalledTimes(1)
  })

  it('cancelling the head runs nothing and shows the next queued prompt', async () => {
    const u = userEvent.setup()
    render(<Two />)
    fireEvent.click(screen.getByText('refuse-A'))
    await dialog()
    fireEvent.click(screen.getByText('refuse-B'))
    await u.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B))
    expect(runA).not.toHaveBeenCalled()
    expect(runB).not.toHaveBeenCalled()
  })

  it('R3-F1: after A is confirmed, B is a FRESH dialog (new mount), and shows a "1 of N" cue only while more than one waits', async () => {
    render(<Two />)
    fireEvent.click(screen.getByText('refuse-A'))
    const first = await dialog()
    expect(first).not.toHaveTextContent(/1 of/)               // a lone prompt has no cue
    fireEvent.click(screen.getByText('refuse-B'))
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('1 of 2'))
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(runA).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B))
    const second = await dialog()
    expect(second).not.toBe(first)                            // remounted, not re-texted under the same open dialog
    expect(second).not.toHaveTextContent(/1 of/)
    expect(runB).not.toHaveBeenCalled()
  })

  // R4-B1 / R4-F1: the queue-advance input boundary. Once both prompts are open, setTimeout is faked so the settle window is ours to
  // advance. RTL's waitFor / userEvent hang under fake timers, so from there on only sync fireEvent + act flushes are used, and every
  // query is the LIVE alertdialog (never a handle saved from A, which is detached by then).
  describe('queue-advance input boundary (R4-B1 / R4-F1)', () => {
    const live = (name: string) => within(screen.getByRole('alertdialog')).getByRole('button', { name })
    const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
    const settle = () => act(async () => { vi.advanceTimersByTime(QUEUE_ADVANCE_SETTLE_MS + 1) })
    afterEach(() => { vi.useRealTimers() })

    async function openBoth() {
      render(<Two />)
      fireEvent.click(screen.getByText('refuse-A'))
      await dialog()
      fireEvent.click(screen.getByText('refuse-B'))
      await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('1 of 2'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    }
    const aria = (el: HTMLElement) => el.getAttribute('aria-disabled')
    const focused = () => document.activeElement as HTMLElement
    // userEvent hangs under these fake timers (and advancing them would eat the settle window), so keyboard activation is driven by
    // hand on the FOCUSED element, the way a browser does it: Enter clicks on keydown, Space on keyup. A bare jsdom keyDown never
    // activates a button, which is why the old Enter half of this helper proved nothing.
    const key = (k: string) => {
      fireEvent.keyDown(focused(), { key: k })
      if (k === 'Enter') fireEvent.click(focused())
      fireEvent.keyUp(focused(), { key: k })
      if (k === ' ') fireEvent.click(focused())
    }
    /** Every way an impatient admin can reach the buttons of whatever dialog is on screen right now: clicks, and keyboard
     *  activation / Escape on whatever element holds focus (Cancel first, then Confirm once focus is moved there like Tab would). */
    const hammer = () => {
      fireEvent.click(live('Restore without a store'))
      fireEvent.click(live('Cancel'))
      for (const k of ['Enter', 'Enter', ' ', 'Escape', 'Escape']) key(k)
      live('Restore without a store').focus()                  // must take focus while aria-disabled
      expect(focused()).toBe(live('Restore without a store'))
      for (const k of ['Enter', 'Enter', ' ', 'Escape']) key(k)
    }

    it('Enter, Escape and clicks right after A is cancelled do nothing to B (both buttons visibly disabled, B stays open and unrun)', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(aria(live('Cancel'))).toBe('true')
      expect(aria(live('Restore without a store'))).toBe('true')   // and not relabelled "Restoring…"
      expect(live('Restore without a store')).not.toBeDisabled()   // aria-disabled, never `disabled`: it must stay focusable
      hammer()
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(runA).not.toHaveBeenCalled()
      expect(runB).not.toHaveBeenCalled()
      expect(toast.info).toHaveBeenCalledTimes(1)               // only A's dismissal; B was never dismissed
    })

    it('a click on B\'s Confirm right after A is confirmed does not run B\'s closure', async () => {
      await openBoth()
      fireEvent.click(live('Restore without a store'))
      await flush()
      expect(runA).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(aria(live('Restore without a store'))).toBe('true')
      hammer()
      await flush()
      expect(runB).not.toHaveBeenCalled()
      expect(toast.info).not.toHaveBeenCalled()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
    })

    it('after the settle window B\'s buttons work normally: Confirm runs B', async () => {
      await openBoth()
      fireEvent.click(live('Restore without a store'))
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      await settle()
      expect(live('Cancel')).toBeEnabled()
      expect(live('Restore without a store')).toBeEnabled()
      expect(aria(live('Cancel'))).toBeNull()
      expect(aria(live('Restore without a store'))).toBeNull()
      fireEvent.click(live('Restore without a store'))
      await flush()
      expect(runB).toHaveBeenCalledTimes(1)
      expect(runA).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })

    it('after the settle window B can be cancelled (the queue is empty: no new window)', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      await settle()
      fireEvent.click(live('Cancel'))
      await flush()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(toast.info).toHaveBeenCalledTimes(2)
      expect(runA).not.toHaveBeenCalled()
      expect(runB).not.toHaveBeenCalled()
    })

    it('focus stays inside the live dialog on Cancel through the settle window and after it (aria-disabled keeps the buttons focusable)', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      const dlg = screen.getByRole('alertdialog')
      expect(dlg).toHaveTextContent(MSG_B)
      expect(document.activeElement).toBe(live('Cancel'))
      expect(dlg).toContainElement(document.activeElement as HTMLElement)
      expect(aria(live('Cancel'))).toBe('true')
      await settle()
      expect(screen.getByRole('alertdialog')).toBe(dlg)
      expect(screen.getByRole('alertdialog')).toContainElement(document.activeElement as HTMLElement)
      expect(document.activeElement).toBe(live('Cancel'))
      expect(aria(live('Cancel'))).toBeNull()
    })

    it('the same holds when B replaces a CONFIRMED A: focus lands on B\'s Cancel inside the dialog', async () => {
      await openBoth()
      fireEvent.click(live('Restore without a store'))
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(document.activeElement).toBe(live('Cancel'))
      await settle()
      expect(screen.getByRole('alertdialog')).toContainElement(document.activeElement as HTMLElement)
    })

    it('Enter / Space on the focused (aria-disabled) Cancel and on Confirm, and Escape, do nothing during the window', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      expect(document.activeElement).toBe(live('Cancel'))
      key('Enter')
      key(' ')
      key('Escape')
      live('Restore without a store').focus()                               // what Tab does; it only works while focusable
      expect(document.activeElement).toBe(live('Restore without a store'))   // the trap cycles inside the modal
      key('Enter')
      key(' ')
      key('Escape')
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(runB).not.toHaveBeenCalled()
      expect(runA).not.toHaveBeenCalled()
      expect(toast.info).toHaveBeenCalledTimes(1)                           // only A's dismissal
    })

    it('after the window, Enter on the focused Cancel dismisses B and Enter on Confirm runs B', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      await settle()
      expect(document.activeElement).toBe(live('Cancel'))
      key('Enter')
      await flush()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(toast.info).toHaveBeenCalledTimes(2)
      expect(runB).not.toHaveBeenCalled()
    })

    it('after the window, Escape dismisses B and Space on the tabbed-to Confirm runs B', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      await settle()
      live('Restore without a store').focus()                               // what Tab does; it only works while focusable
      expect(document.activeElement).toBe(live('Restore without a store'))
      key(' ')
      await flush()
      expect(runB).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })

    it('after the window, Escape dismisses B', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      await settle()
      key('Escape')
      await flush()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(toast.info).toHaveBeenCalledTimes(2)
      expect(runB).not.toHaveBeenCalled()
    })

    // R5-B1: a key held down to dismiss A keeps auto-repeating after B's settle window has passed. A browser sends the repeats
    // with `repeat: true` and clicks a button on every Enter keydown that is not default-prevented, so that is what is modelled here.
    it('R5-B1: a held Escape (auto-repeat) that outlives the settle window does not dismiss B unread; a fresh Escape then does', async () => {
      await openBoth()
      fireEvent.keyDown(focused(), { key: 'Escape' })           // the first press dismisses A
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      await settle()                                            // still held: the window is over
      fireEvent.keyDown(focused(), { key: 'Escape', repeat: true })
      fireEvent.keyDown(focused(), { key: 'Escape', repeat: true })
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(toast.info).toHaveBeenCalledTimes(1)               // only A's dismissal
      fireEvent.keyDown(focused(), { key: 'Escape' })           // released and pressed again on purpose
      await flush()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(toast.info).toHaveBeenCalledTimes(2)
    })

    it('R5-B1: a held Enter on Cancel (auto-repeat) that outlives the settle window does not dismiss B unread', async () => {
      await openBoth()
      fireEvent.keyDown(focused(), { key: 'Enter' })
      fireEvent.click(focused())                                // the first Enter clicks A's Cancel
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(document.activeElement).toBe(live('Cancel'))
      await settle()
      for (let i = 0; i < 3; i++) {
        const notPrevented = fireEvent.keyDown(focused(), { key: 'Enter', repeat: true })
        if (notPrevented) fireEvent.click(focused())            // the browser's own click for an unhandled Enter
      }
      await flush()
      expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B)
      expect(toast.info).toHaveBeenCalledTimes(1)
      expect(runB).not.toHaveBeenCalled()
    })

    it('R5-B1: a held Enter on Confirm (auto-repeat) after the window does not run B; a fresh Enter does', async () => {
      await openBoth()
      fireEvent.click(live('Cancel'))
      await flush()
      await settle()
      live('Restore without a store').focus()
      const press = (repeat: boolean) => {
        const notPrevented = fireEvent.keyDown(focused(), { key: 'Enter', repeat })
        if (notPrevented) fireEvent.click(focused())
      }
      press(true)
      await flush()
      expect(runB).not.toHaveBeenCalled()
      press(false)
      await flush()
      expect(runB).toHaveBeenCalledTimes(1)
    })

    // Only Enter / Space auto-repeat is swallowed on the buttons: a held Tab (focus trap) or arrow key must keep working.
    it('R5-B1: auto-repeat is dropped only for Enter / Space on the buttons; a held Tab or arrow key is not default-prevented', async () => {
      await openBoth()
      await settle()
      const btn = focused()
      expect(fireEvent.keyDown(btn, { key: 'Tab', repeat: true })).toBe(true)
      expect(fireEvent.keyDown(btn, { key: 'ArrowRight', repeat: true })).toBe(true)
      expect(fireEvent.keyDown(btn, { key: 'Enter', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(btn, { key: ' ', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(btn, { key: 'Enter' })).toBe(true)   // a fresh press is left alone
    })

    it('a first-open single prompt is clickable immediately (no settle window)', async () => {
      const u = userEvent.setup({ delay: null })
      render(<Two />)
      fireEvent.click(screen.getByText('refuse-A'))
      await dialog()
      expect(live('Cancel')).toBeEnabled()
      expect(live('Restore without a store')).toBeEnabled()
      await u.click(live('Restore without a store'))
      await waitFor(() => expect(runA).toHaveBeenCalledTimes(1))
    })

    it('a prompt that arrives after the queue emptied is a first open again (no window)', async () => {
      const u = userEvent.setup({ delay: null })
      render(<Two />)
      fireEvent.click(screen.getByText('refuse-A'))
      await u.click(await dialogBtn('Cancel'))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      fireEvent.click(screen.getByText('refuse-B'))
      await dialog()
      expect(live('Cancel')).toBeEnabled()
      expect(live('Restore without a store')).toBeEnabled()
    })
  })

  it('R3-F1/R4-B1: a double Cancel on A dismisses only A; B stays open, runs nothing, and the admin is told A was not put back', async () => {
    const u = userEvent.setup()
    render(<Two />)
    fireEvent.click(screen.getByText('refuse-A'))
    await dialog()
    fireEvent.click(screen.getByText('refuse-B'))
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('1 of 2'))
    await u.click(await dialogBtn('Cancel'))
    // the second click goes to the LIVE button of the prompt that replaced A
    const liveCancel = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
    await u.click(liveCancel)
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(MSG_B))
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(MSG_A)
    expect(runA).not.toHaveBeenCalled()
    expect(runB).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(toast.info).toHaveBeenCalledWith('Guard A was not put back. Their status and store were left as they are.', expect.anything())
    expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining('Nothing was changed'), expect.anything())
  })
})
