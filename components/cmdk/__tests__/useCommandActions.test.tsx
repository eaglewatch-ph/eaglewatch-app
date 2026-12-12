import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'

const m = vi.hoisted(() => ({
  gate: null as null | Promise<boolean>,
  online: true,
  waiting: 0,
  signOutAction: vi.fn(async () => {}),
  toast: { error: vi.fn(), warning: vi.fn() },
}))

vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: () => m.signOutAction() }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'A' }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ resetFilingKindsCache: vi.fn() }))
vi.mock('sonner', () => ({ toast: m.toast }))
// CmdKProvider reads the router to refresh pin-consumer pages after an unpin.
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
// useCommandActions reads the favourites context for the this-page commands.
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => null }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => m.online }))
vi.mock('@/lib/offline/use-queue-pending', () => ({ countWaiting: async () => m.waiting }))

vi.mock('@/components/nav/NavGroupMemory', () => ({
  useNavGroupState: () => ({ canCollapse: true, groupCount: 3, savedLabels: [], persist: true }),
  useNavGroupMemory: () => ({ collapseAll: vi.fn(), expandAll: vi.fn() }),
}))
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { useCommandActions } from '../useCommandActions'
import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { expectAt4Cleared, seedAt4 } from '@/lib/offline/__tests__/helpers/sign-out-at4'
import { idbGetAll } from '@/lib/offline/idb'
import { isSignedOutLatched, resetSignedOutLatchForTests, subscribeNotices } from '@/lib/offline/notices'

const wrapper = ({ children }: { children: React.ReactNode }) => <ShortcutsProvider>{children}</ShortcutsProvider>

beforeEach(() => {
  m.online = true; m.waiting = 0; m.gate = null
  vi.stubGlobal('caches', { delete: () => m.gate ?? Promise.resolve(true) })
  m.signOutAction.mockClear(); m.toast.error.mockClear(); m.toast.warning.mockClear()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); resetSignedOutLatchForTests(); document.querySelectorAll('[data-slot="dialog-content"]').forEach((n) => n.remove()) })

describe('useCommandActions — sign-out', () => {
  it('offline shows a toast and does not call the action', async () => {
    m.online = false
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(m.toast.error).toHaveBeenCalledWith("Offline — can't sign out", expect.objectContaining({ id: 'cmdk-signout-offline' }))
    expect(m.signOutAction).not.toHaveBeenCalled()
  })

  it('waiting reports ask first; the toast action signs out', async () => {
    m.waiting = 1
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(m.signOutAction).not.toHaveBeenCalled()
    const [msg, opts] = m.toast.warning.mock.calls[0]
    expect(msg).toBe('1 report is waiting to send on this device')
    expect(opts.id).toBe('cmdk-signout-waiting') // repeated Cmd-K sign-outs replace, not stack
    opts.action.onClick()
    // Sign-out now waits for beforeSignOut (the capped offline-data tidy) before the action.
    await waitFor(() => expect(m.signOutAction).toHaveBeenCalledTimes(1))
  })

  it('going offline before "Sign out anyway" is clicked blocks it', async () => {
    m.waiting = 2
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    m.online = false
    m.toast.warning.mock.calls[0][1].action.onClick()
    expect(m.signOutAction).not.toHaveBeenCalled()
    expect(m.toast.error).toHaveBeenCalledWith("Offline — can't sign out", expect.objectContaining({ id: 'cmdk-signout-offline' }))
  })

  it('going offline during the queue read blocks it', async () => {
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    const p = result.current['auth.sign-out']()
    m.online = false
    await act(async () => { await p })
    expect(m.signOutAction).not.toHaveBeenCalled()
  })

  it('online with nothing waiting signs out', async () => {
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(m.signOutAction).toHaveBeenCalledTimes(1)
  })

  it('identity, shells, resource records gone; queue items and drafts untouched', async () => {
    await seedAt4('A')
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(m.signOutAction).toHaveBeenCalledTimes(1)
    await expectAt4Cleared('A')
  })

  it('submission is deferred until beforeSignOut settles and then goes ahead exactly once', async () => {
    let release!: (v: boolean) => void
    m.gate = new Promise<boolean>((r) => { release = r })
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    const done = result.current['auth.sign-out']() as Promise<void>
    await new Promise((r) => setTimeout(r, 30))
    expect(m.signOutAction).not.toHaveBeenCalled()
    release(true)
    await act(async () => { await done })
    expect(m.signOutAction).toHaveBeenCalledTimes(1)
  })

  it('sign-out proceeds when the clear never settles (500 ms cap)', async () => {
    m.gate = new Promise<boolean>(() => {})
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(m.signOutAction).toHaveBeenCalledTimes(1)
  })

  it('offline: the toast shows, no notice is sent, nothing is latched or cleared', async () => {
    await seedAt4('A')
    m.online = false
    const heard: unknown[] = []
    const off = subscribeNotices(['signing-out'], (n) => heard.push(n))
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    off()
    expect(heard).toEqual([])
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
    expect((await idbGetAll('meta')).length).toBeGreaterThan(0)
  })

  it('sign-out action rejects -> latch released', async () => {
    m.signOutAction.mockRejectedValueOnce(new Error('lie-fi'))
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await expect(result.current['auth.sign-out']()).rejects.toThrow('lie-fi') })
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
  })
})

describe('useCommandActions — sign-out with the session already gone', () => {
  it('normal sign-out (rejects with the real redirect(/login) error) -> no hard navigation, rethrown, latch released as before', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    const redirectError = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/login;307;' })
    m.signOutAction.mockRejectedValueOnce(redirectError)
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await expect(result.current['auth.sign-out']()).rejects.toBe(redirectError) })
    expect(assign).not.toHaveBeenCalled()
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
  })

  it('signed-out rejection -> goes to /login and resolves (no throw), latch kept', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    m.signOutAction.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    const { result } = renderHook(() => useCommandActions(), { wrapper })
    await act(async () => { await result.current['auth.sign-out']() })
    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(true)
  })
})

describe('useCommandActions — help.shortcuts', () => {
  function Probe() {
    const a = useCommandActions()
    return <button type="button" onClick={() => void a['help.shortcuts']()}>go</button>
  }

  it('waits for the palette to unmount before opening the help screen', async () => {
    vi.useFakeTimers()
    const palette = document.createElement('div')
    palette.setAttribute('data-slot', 'dialog-content')
    document.body.appendChild(palette)
    render(<ShortcutsProvider><Probe /></ShortcutsProvider>)
    await act(async () => { screen.getByRole('button', { name: 'go' }).click() })
    await act(async () => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('dialog')).toBeNull()
    palette.remove()
    await act(async () => { vi.advanceTimersByTime(50) })
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy()
  })

  it('gives up waiting after 1s rather than never opening', async () => {
    vi.useFakeTimers()
    const palette = document.createElement('div')
    palette.setAttribute('data-slot', 'dialog-content')
    document.body.appendChild(palette)
    render(<ShortcutsProvider><Probe /></ShortcutsProvider>)
    await act(async () => { screen.getByRole('button', { name: 'go' }).click() })
    await act(async () => { vi.advanceTimersByTime(1100) })
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy()
  })
})

describe('useCommandActions — help.shortcuts focus handoff', () => {
  let captured: ReturnType<typeof useCmdK> | null = null
  let actions: ReturnType<typeof useCommandActions> | null = null
  function Probe() {
    captured = useCmdK()
    actions = useCommandActions()
    return null
  }

  beforeEach(() => {
    vi.useFakeTimers()
    // jsdom has no layout; focus-fallback's visibility check reads getClientRects.
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
  })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  function setup() {
    return render(
      <ShortcutsProvider>
        <MobileNavProvider>
          <CmdKProvider pages={[]} commands={[]} userId="u1" entitySearch={false}>
            <Probe />
            <button id="opener" type="button">opener</button>
            <main id="main-content" tabIndex={-1} />
          </CmdKProvider>
        </MobileNavProvider>
      </ShortcutsProvider>,
    )
  }

  // Stand-in for Radix's DialogContent: focus sits inside it while it is open.
  function mountFakePalette() {
    const palette = document.createElement('div')
    palette.setAttribute('data-slot', 'dialog-content')
    const input = document.createElement('input')
    palette.appendChild(input)
    document.body.appendChild(palette)
    input.focus()
    return palette
  }

  const helpDialog = () => screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })
  const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

  it('recorded opener: focuses it once the palette is gone, then opens help; Escape returns to it', async () => {
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    await act(async () => { captured!.setOpen(true) })
    const palette = mountFakePalette()
    expect(document.activeElement).not.toBe(opener)

    await act(async () => { actions!['help.shortcuts']() })
    // Radix's close-focus callback fires while help is still pending: the
    // suppress flag must stop it focusing the opener out of turn.
    const e = new Event('focus', { cancelable: true })
    await act(async () => { captured!.onCloseAutoFocus(e) })
    expect(e.defaultPrevented).toBe(true)
    expect(document.activeElement).not.toBe(opener)

    await act(async () => { vi.advanceTimersByTime(100) })
    expect(helpDialog()).toBeNull() // still waiting for the palette to unmount
    palette.remove() // focus drops to <body>, as when Radix unmounts the dialog
    expect(document.activeElement).toBe(document.body)
    await act(async () => { vi.advanceTimersByTime(50) })
    expect(helpDialog()).toBeTruthy()

    await escape()
    expect(helpDialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('no recorded opener (opened from <body>): focuses #main-content, then opens help', async () => {
    setup()
    await act(async () => { captured!.setOpen(true) })
    expect(captured!.takeReturnFocus()).toBeNull()
    const palette = mountFakePalette()

    await act(async () => { actions!['help.shortcuts']() })
    palette.remove()
    await act(async () => { vi.advanceTimersByTime(50) })
    expect(helpDialog()).toBeTruthy()

    await escape()
    expect(helpDialog()).toBeNull()
    expect(document.activeElement).toBe(document.getElementById('main-content'))
  })

  it('suppresses the close-focus restore only for the one close that opens help', async () => {
    setup()
    const opener = document.getElementById('opener')!
    opener.focus()
    await act(async () => { captured!.setOpen(true) })
    mountFakePalette()
    await act(async () => { actions!['help.shortcuts']() })
    await act(async () => { captured!.onCloseAutoFocus(new Event('focus', { cancelable: true })) })
    expect(document.activeElement).not.toBe(opener) // this close was suppressed
    // A later, ordinary close restores focus again.
    document.body.focus()
    await act(async () => { captured!.onCloseAutoFocus(new Event('focus', { cancelable: true })) })
    expect(document.activeElement).toBe(opener)
  })
})
