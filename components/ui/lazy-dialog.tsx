'use client'

// components/ui/lazy-dialog.tsx
//
// Code-splits a dialog (and the Radix code behind it) out of First Load JS
// WITHOUT changing what the user sees or can do while the chunk is fetched or
// if the fetch fails. This file must stay free of Radix and of every
// components/ui/* wrapper around it — importing either would drag the very code
// we are deferring back into the eager graph (test: lazy-dialog-imports).
//
// next/dynamic would give a null-while-loading gap and let a rejected chunk
// escape to the route's error boundary (losing the page and its unsaved state),
// so this uses React.lazy + Suspense directly: same splitting, but the fallback
// is a real modal shell and a failed load is caught HERE.
//
// SSR: the inner only server-renders if a caller mounts this already open; none
// does in production, so in practice it is client-only like next/dynamic
// ssr:false was.

import { createPortal } from 'react-dom'
import {
  Component,
  Suspense,
  createElement,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import { isPageCovered } from '@/lib/auth/page-cover'
import {
  isChunkLoadError,
  isOnlineNow,
  markChunkReload,
  planChunkRecovery,
  readLastChunkReload,
  type ChunkRecoveryAction,
} from '@/lib/chunk-error'
import { focusFirstAvailable } from '@/lib/ui/focus-fallback'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import { TAP_MD } from '@/lib/ui/tap-target'
import { dropRepeat } from '@/lib/ui/soft-disabled'

type Loader<P> = () => Promise<{ default: ComponentType<P> }>

// Tags a rejection of the loader itself (the chunk fetch / import()), so the
// boundary below can tell it apart from an error the LOADED dialog throws while
// rendering — that one is not ours and must reach the route's error boundary.
class DialogLoadError extends Error {
  readonly cause: unknown
  constructor(cause: unknown) {
    const c = cause as { name?: string; message?: string } | null | undefined
    super(c?.message ?? String(cause))
    // Keep the original name/message so isChunkLoadError still recognises it.
    this.name = c?.name ?? 'Error'
    this.cause = cause
  }
}

function lazyWithTaggedFailure<P>(load: Loader<P>) {
  return lazy(async () => {
    try {
      return await load()
    } catch (e) {
      throw new DialogLoadError(e)
    }
  })
}

// Escape while the shell / error UI shows. Radix listens for Escape on the
// DOCUMENT in the capture phase (react-use-escape-keydown) and preventDefaults it.
// This listener sits one step earlier — on WINDOW, capture phase — and also stops
// propagation, so an outer Radix dialog the user opened this one from is not
// dismissed by the same key press. preventDefault keeps surfaces that check
// `defaultPrevented` (StatusSection) treating the key as consumed. The handler is
// read through a ref so the listener is attached once per mount — in a LAYOUT effect,
// the same commit in which DialogFrame takes focus: a passive effect can run a task
// later, and an Escape pressed in that gap (focus already in the shell) was dropped.
// (The mirror gap remains at hand-off: this listener goes with the shell at commit, while the loaded Radix
// dialog hears Escape from its own passive effect — one task later. Accepted: no focus has moved there yet.)
// `ignoreKeyRepeat` (opt-in; the buttons below also drop a repeated Enter / Space): a repeated Escape (`event.repeat`, a held key) is left alone, so a key still held from an earlier
// dialog cannot dismiss this one unread. It is returned before preventDefault/stopPropagation, so the event is not consumed either.
function useEscape(onEscape: () => void, ignoreKeyRepeat = false) {
  const ref = useRef(onEscape)
  useLayoutEffect(() => { ref.current = onEscape })
  useLayoutEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      // The account-mismatch cover is up: this dialog belongs to the previous user and must not react to the cover's keys.
      if (isPageCovered()) return
      if (ignoreKeyRepeat && e.repeat) return
      e.preventDefault()
      e.stopPropagation()
      ref.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [ignoreKeyRepeat])
}

// Keeps focus in the frame and away from outer layers. Two jobs, one capture
// listener on window (so it runs before any document-level one):
//  - focus that lands INSIDE the frame is hidden from an outer Radix modal, whose
//    FocusScope compares DOM containment on document-level focusin/focusout and
//    would yank focus back to its own content. (Pointer events need no help:
//    Radix judges "outside" by the React tree, and a portal child is inside it.)
//  - focus that lands OUTSIDE the frame while it is the top trap is sent back in.
//    Something else can move focus after the frame took it: a Radix DropdownMenu
//    whose item opened this dialog focuses its trigger from a delayed
//    onCloseAutoFocus, and the trap only handles Tab, so Enter/Space would then
//    reach the page under the visible modal. The outer layer is not told either.
function useKeepFocusInside(panelRef: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    let lastInside: HTMLElement | null = null
    function onFocus(e: FocusEvent) {
      // Covered: leave focus to the cover (it pulls focus into itself; this trap would fight it).
      if (isPageCovered()) return
      const panel = panelRef.current
      // A disconnected panel is being replaced (the loaded dialog may be autofocusing
      // its first field in this very commit): let that focus stand.
      if (!panel || !panel.isConnected) return
      if (e.type === 'focusout') {
        if (e.relatedTarget instanceof Node && panel.contains(e.relatedTarget)) e.stopPropagation()
        return
      }
      const target = e.target
      if (!(target instanceof Node)) return
      if (panel.contains(target)) {
        if (target instanceof HTMLElement) lastInside = target
        e.stopPropagation()
        return
      }
      if (!isTopFocusTrap(panel)) return // a higher trap (or none yet) owns the keyboard
      e.stopPropagation()
      const back = lastInside && lastInside.isConnected && panel.contains(lastInside) ? lastInside : panel
      back.focus({ preventScroll: true })
    }
    window.addEventListener('focusin', onFocus, true)
    window.addEventListener('focusout', onFocus, true)
    return () => {
      window.removeEventListener('focusin', onFocus, true)
      window.removeEventListener('focusout', onFocus, true)
    }
  }, [panelRef])
}

type FrameProps = {
  role: 'alertdialog' | 'dialog'
  label: string
  busy?: boolean
  onEscape: () => void
  /** Skip a repeated Escape (see useEscape). */
  ignoreKeyRepeat?: boolean
  /** Called when the frame unmounts with nobody else holding focus. */
  restoreFocus: () => void
  children: ReactNode
}

// The modal frame shared by the loading shell and the error UI. Same overlay and
// panel look as components/ui/alert-dialog (classes copied, not imported). It is
// keyboard-modal on its own: focus moves into the panel and Tab is trapped via
// the shared stack, so CmdK / the shortcut-help key / other traps see a modal.
function DialogFrame({ role, label, busy = false, onEscape, ignoreKeyRepeat = false, restoreFocus, children }: FrameProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  // Order matters: the isolation listener must be attached BEFORE focus moves into
  // the panel, or the first focusin reaches the outer layer.
  useKeepFocusInside(panelRef)

  // Take focus ourselves, before useFocusTrap's effect, so the panel (not <body>)
  // is focused while the shell shows. When this frame is replaced by the loaded
  // dialog, that dialog autofocuses its first field in the commit; the trap sees
  // focus is no longer ours and does not pull it back to the opener (and then to
  // the dialog's close button). Restoring is done below instead, and only if
  // nobody else has taken focus.
  useLayoutEffect(() => { panelRef.current?.focus() }, [])
  const restoreRef = useRef(restoreFocus)
  useLayoutEffect(() => { restoreRef.current = restoreFocus })
  useEffect(() => () => {
    const a = document.activeElement
    if (!a || a === document.body) restoreRef.current()
  }, [])

  useFocusTrap(true, panelRef)
  useEscape(onEscape, ignoreKeyRepeat)
  if (typeof document === 'undefined') return null
  // Portalled to <body>, like Radix: an ancestor with a transform / overflow /
  // table context would otherwise break the fixed layout (or the DOM nesting, in a
  // <tbody>), and an outer Radix modal sets pointer-events:none on <body>, which
  // the explicit `auto` here overrides so this frame stays clickable.
  return createPortal(
    <div style={{ pointerEvents: 'auto' }}>
      <div
        aria-hidden
        className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        data-state="open"
      />
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-label={label}
        aria-busy={busy ? 'true' : undefined}
        data-state="open"
        data-slot="dialog-content"
        tabIndex={-1}
        className="fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg border bg-background p-6 shadow-lg duration-200 outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:max-w-sm"
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

const BTN_BASE =
  'inline-flex items-center justify-center rounded-md px-4 py-2 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 ' + TAP_MD
const BTN_PRIMARY = `${BTN_BASE} bg-primary text-primary-foreground hover:bg-primary/90`
const BTN_OUTLINE = `${BTN_BASE} border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground`

/** The Suspense fallback: a modal stand-in while the dialog's chunk loads. */
export function LazyDialogShell({
  role, label, onDismiss, dismissDisabled = false, ignoreKeyRepeat = false, restoreFocus,
}: {
  role: 'alertdialog' | 'dialog'
  label: string
  onDismiss: () => void
  dismissDisabled?: boolean
  ignoreKeyRepeat?: boolean
  restoreFocus: () => void
}) {
  // No explicit restoreFocus here: focus is still inside the mounted frame, so
  // useKeepFocusInside would bounce it straight back. DialogFrame's unmount cleanup
  // restores it once the frame is gone.
  const onEscape = useCallback(() => {
    if (dismissDisabled) return
    onDismiss()
  }, [dismissDisabled, onDismiss])
  return (
    <DialogFrame role={role} label={label} busy onEscape={onEscape} ignoreKeyRepeat={ignoreKeyRepeat} restoreFocus={restoreFocus}>
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span
          aria-hidden
          className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
        />
        <p aria-live="polite">Loading…</p>
      </div>
      {/* Escape is no way out on a phone. The panel keeps focus (so the dialog's
          own autofocus and the handoff behave as before); Cancel is in the Tab cycle. */}
      <div className="flex justify-end">
        <button type="button" className={BTN_OUTLINE} disabled={dismissDisabled} onClick={onEscape} onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}>
          Cancel
        </button>
      </div>
    </DialogFrame>
  )
}

const MESSAGES: Record<ChunkRecoveryAction, string> = {
  reload: 'A new version of the app is available.',
  offline: "You're offline. Reconnect, then reload the page to open this.",
  connection: "Couldn't load this. Check your connection, then reload the page.",
  surface: "Couldn't load this. Check your connection, then reload the page.",
}
const BACK_ONLINE_MESSAGE = "You're back online. Reload the page to open this."

// Shown in place of the dialog when its chunk failed to load. There is no Try
// again: the bundler caches a failed chunk load for the life of the page, so a
// second import() would reject at once without touching the network (see
// LoadBoundary). The only way forward is a page reload. It is never automatic —
// the page may hold unsaved work — so every route to it is a button press.
function LoadErrorFrame({
  action, role, label, onDismiss, dismissDisabled, ignoreKeyRepeat = false, restoreFocus,
}: {
  action: ChunkRecoveryAction
  role: 'alertdialog' | 'dialog'
  label: string
  onDismiss: () => void
  dismissDisabled: boolean
  /** Opt-in: a repeated (held) Escape, and a repeated Enter / Space on either button, is ignored, as in the loading shell. */
  ignoreKeyRepeat?: boolean
  restoreFocus: () => void
}) {
  // (Focus is restored by DialogFrame's unmount cleanup; see onEscape above.)
  const cancel = useCallback(() => {
    if (dismissDisabled) return
    onDismiss()
  }, [dismissDisabled, onDismiss])

  // Whatever the original failure was, Reload page is only useful while there is a
  // connection: offline, a reload lands on the offline page and loses the page's
  // state. So every error frame follows connectivity; offline it says so and offers
  // Cancel only, back online it shows its own message with Reload page. Never
  // reloads by itself.
  // Read on mount, not assumed: the frame is remounted on every reopen, and the
  // connection may have come back (or gone again) while it was closed. Tracked both
  // ways while mounted, so going offline again hides Reload page.
  const [online, setOnline] = useState(() => isOnlineNow())
  useEffect(() => {
    const up = () => setOnline(true)
    const down = () => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])
  const canReload = online

  // Focus the first control. A passive effect of THIS component runs after the
  // focus trap's (a child's), and after the loading shell's unmount cleanup, which
  // hands focus back to the opener in the same flush — an autoFocus attribute
  // would be undone by that cleanup.
  const primaryRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { primaryRef.current?.focus() }, [])
  // Reload page vanishing under the focused element (connection lost) must not
  // strand a keyboard user on <body>: move to the one control left.
  useEffect(() => {
    if (!canReload && (!document.activeElement || document.activeElement === document.body)) {
      primaryRef.current?.focus()
    }
  }, [canReload])

  function reload() {
    // Mark first so a chunk that still fails after the reload lands on the
    // 'connection' message instead of offering "a new version" again and again.
    markChunkReload(Date.now())
    window.location.reload()
  }

  return (
    <DialogFrame role={role} label={label} onEscape={cancel} ignoreKeyRepeat={ignoreKeyRepeat} restoreFocus={restoreFocus}>
      <p className="text-sm">{!online ? MESSAGES.offline : action === 'offline' ? BACK_ONLINE_MESSAGE : MESSAGES[action]}</p>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button
          type="button"
          ref={canReload ? undefined : primaryRef}
          className={canReload ? BTN_OUTLINE : BTN_PRIMARY}
          disabled={dismissDisabled}
          onClick={cancel}
          onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}
        >
          Cancel
        </button>
        {canReload && (
          <button type="button" ref={primaryRef} className={BTN_PRIMARY} onClick={reload} onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}>Reload page</button>
        )}
      </div>
    </DialogFrame>
  )
}

// What to return focus to when the dialog closes. Normally the focused element
// at open time. A menu item is the exception: Radix closes its menu (unmounting
// the item) when it is chosen, so the item is a useless target — use the button
// that opened the menu instead.
//
// Known limitation: Safari and Firefox on macOS do not focus a button on click, so
// activeElement can be <body> there and the opener is null; focus then falls back
// to #main-content (see focusFirstAvailable). Accepted.
function openerFor(active: Element | null): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body) return null
  const menu = active.closest('[role="menu"]')
  if (!menu) return active
  const byControls = menu.id
    ? Array.from(document.querySelectorAll<HTMLElement>('[aria-controls]')).find(
        (el) => el.getAttribute('aria-controls') === menu.id,
      )
    : undefined
  return (
    byControls ??
    document.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]') ??
    active
  )
}

type BoundaryProps = {
  open: boolean
  role: 'alertdialog' | 'dialog'
  label: string
  onDismiss: () => void
  dismissDisabled: boolean
  ignoreKeyRepeat: boolean
  restoreFocus: () => void
  children: ReactNode
}
type BoundaryState = { error: unknown; action: ChunkRecoveryAction | null }

// Catches a failed chunk LOAD around the Suspense below it so the failure never
// reaches the route's error boundary — and only that: any other error (the loaded
// dialog throwing while it renders) is rethrown from render() and goes up to the
// route boundary as it would without this wrapper.
//
// There is deliberately NO in-place retry (no Try again, no retry on reopen, none
// on the `online` event). Turbopack's browser runtime caches the chunk-load
// promise per chunk URL for the life of the page (loadChunkCached and its maps in
// the turbopack-*.js runtime chunk), so after one failed load a new import()
// sends no request and rejects again at once; a React.lazy swapped for a fresh one
// changes nothing. Measured in a production-build walk. Only a page reload
// refetches, so the error frame offers exactly that, and the failure sticks for
// the page's lifetime: reopening shows the same frame again without calling the
// loader.
class LoadBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null, action: null }

  // The recovery plan is computed here, in the same render that swaps the shell
  // for the error UI, so there is never a commit showing neither.
  static getDerivedStateFromError(error: unknown): BoundaryState {
    if (!(error instanceof DialogLoadError)) return { error, action: null }
    const cause = error.cause as { name?: string; message?: string } | null | undefined
    const action = planChunkRecovery({
      isChunkError: isChunkLoadError({ name: cause?.name, message: cause?.message }),
      online: isOnlineNow(),
      lastReloadAt: readLastChunkReload(),
      // clock-render-ok: only runs after a rejected import(), on the client, never during SSR/first hydration.
      now: Date.now(),
    })
    return { error, action }
  }

  componentDidCatch(error: unknown) {
    const { action } = this.state
    if (!(error instanceof DialogLoadError) || !action) return
    // Connectivity failures are reported but not as crashes (see
    // lib/use-chunk-recovery.ts): level 'info' + a chunk_recovery tag keeps
    // them countable without flooding the crash stream.
    if (action === 'surface') void captureExceptionLazy(error.cause)
    else void captureExceptionLazy(error.cause, { level: 'info', tags: { chunk_recovery: action } })
  }

  render() {
    const { error, action } = this.state
    if (!error) return this.props.children
    // Not a load failure: not ours to handle, pass it up.
    if (!(error instanceof DialogLoadError) || !action) throw error
    // Closed (cancelled while loading, or a late reject): show nothing. The
    // failure is remembered, so the next open shows the frame at once.
    if (!this.props.open) return null
    const { role, label, onDismiss, dismissDisabled, ignoreKeyRepeat, restoreFocus } = this.props
    return (
      <LoadErrorFrame
        action={action}
        role={role}
        label={label}
        onDismiss={onDismiss}
        dismissDisabled={dismissDisabled}
        ignoreKeyRepeat={ignoreKeyRepeat}
        restoreFocus={restoreFocus}
      />
    )
  }
}

/**
 * Mounts a lazily loaded dialog. `load` is the module-level
 * `() => import('./Inner')` for a component taking props P; `renderProps`
 * builds those props on every render (so the inner always sees the latest),
 * with `restoreFocus` for it to return focus to whatever opened the dialog.
 *
 * Renders nothing — and never calls `load` — until `open` first becomes true.
 * After that the inner stays mounted (reopen is instant, Radix close
 * animations run); closing hides only the shell/error UI. The inner owns its
 * own `open` and must render nothing visible when it is false.
 */
export function LazyDialog<P extends object>({
  open, load, role, label, onDismiss, dismissDisabled = false, ignoreKeyRepeat = false, returnFocusTo, restoreFocusOnClose = false, renderProps,
}: {
  open: boolean
  load: Loader<P>
  role: 'alertdialog' | 'dialog'
  /** The dialog's accessible name, used by the shell and the error UI. */
  label: string
  /** Cancel / Escape while the shell or error UI is showing. */
  onDismiss: () => void
  /** True while the dialog must not be closable (e.g. an action is pending). */
  dismissDisabled?: boolean
  /** Opt-in: the loading shell's and the load-error frame's window Escape listener ignore a repeated (held) Escape. Default off. */
  ignoreKeyRepeat?: boolean
  /**
   * Where focus goes when the shell / error UI is dismissed, for an owner that
   * already tracks its own return target (the command palette). Defaults to the
   * element that had focus when the dialog opened.
   */
  returnFocusTo?: () => HTMLElement | null
  /**
   * Also restore focus (to the same target) after the dialog closes, once the
   * inner has unmounted. For an inner that does not return focus itself — one built
   * on useFocusTrap whose first field is autofocused records THAT field as its
   * opener, which is gone on close, and focus drops to <body>. Radix inners restore
   * through their own onCloseAutoFocus and should not set this.
   */
  restoreFocusOnClose?: boolean
  renderProps: (ctx: { restoreFocus: () => void }) => P
}) {
  // Created once per mount; `load` runs only when this first renders.
  const [Lazy] = useState(() => lazyWithTaggedFailure(load))

  // What had focus when the dialog opened. Captured while rendering the open
  // transition — the DOM is still the pre-commit one, so a menu item the same click
  // is about to unmount is still the active element — and, for a dialog that mounts
  // already open, in the layout effect below (which runs before the shell's passive
  // focus effect).
  const openerRef = useRef<HTMLElement | null>(null)
  const capturedInRenderRef = useRef(false)

  // Capture on the open transition, adjusted during render (see above).
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      openerRef.current = openerFor(document.activeElement)
      capturedInRenderRef.current = true
    }
  }

  // Latch: mount the inner in the same commit `open` first turns true (the effect
  // only keeps it mounted afterwards).
  const [everOpened, setEverOpened] = useState(open)
  useEffect(() => { if (open) setEverOpened(true) }, [open])

  useLayoutEffect(() => {
    if (open && !capturedInRenderRef.current) openerRef.current = openerFor(document.activeElement)
    capturedInRenderRef.current = false
  }, [open])
  const returnFocusToRef = useRef(returnFocusTo)
  useLayoutEffect(() => { returnFocusToRef.current = returnFocusTo })
  const restoreFocus = useCallback(() => {
    // Falls back to #main-content when the target is gone or disabled.
    focusFirstAvailable([returnFocusToRef.current ? returnFocusToRef.current() : openerRef.current])
  }, [])

  // After the inner has unmounted (passive effects: the deleted tree's cleanups run
  // before this), so nothing it does on unmount can take focus back.
  const wasOpenRef = useRef(open)
  useEffect(() => {
    if (wasOpenRef.current && !open && restoreFocusOnClose) restoreFocus()
    wasOpenRef.current = open
  }, [open, restoreFocusOnClose, restoreFocus])

  if (!everOpened && !open) return null

  return (
    <LoadBoundary
      open={open}
      role={role}
      label={label}
      onDismiss={onDismiss}
      dismissDisabled={dismissDisabled}
      ignoreKeyRepeat={ignoreKeyRepeat}
      restoreFocus={restoreFocus}
    >
      <Suspense
        fallback={
          open ? (
            <LazyDialogShell
              role={role}
              label={label}
              onDismiss={onDismiss}
              dismissDisabled={dismissDisabled}
              ignoreKeyRepeat={ignoreKeyRepeat}
              restoreFocus={restoreFocus}
            />
          ) : null
        }
      >
        {createElement(Lazy as ComponentType<P>, renderProps({ restoreFocus }))}
      </Suspense>
    </LoadBoundary>
  )
}
