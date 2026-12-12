// The inbox tells the header bell "a notification was read or dismissed" so the unread badge moves now,
// not at the next 60 s poll. Same shape as lib/offline/queue.ts: a window event for this tab, a
// BroadcastChannel for other tabs (a channel never delivers to the instance that posted). Every access is
// guarded — SSR has no window, and some browsers have no BroadcastChannel.
const EVENT = 'ew:supervisor-notifications-change'
const CHANNEL = 'ew-supervisor-notifications'

let channel: BroadcastChannel | null = null
function getChannel(): BroadcastChannel | null {
  if (channel) return channel
  if (typeof BroadcastChannel === 'undefined') return null
  try { channel = new BroadcastChannel(CHANNEL) } catch { channel = null }
  return channel
}

/** `remote` is true for a message from ANOTHER tab, false for this tab's own window event. `navigating` is true when
 *  the writer is a same-tab link click that is leaving the page (the destination renders itself). */
export type BellChange = { remote: boolean; navigating: boolean }

export function emitSupervisorBellChange(opts: { navigating?: boolean } = {}): void {
  const navigating = opts.navigating === true
  if (typeof window !== 'undefined') {
    try { window.dispatchEvent(new CustomEvent(EVENT, { detail: { navigating } })) } catch { /* ignore */ }
  }
  try { getChannel()?.postMessage({ type: 'change', navigating }) } catch { /* ignore */ }
}

export function subscribeSupervisorBellChange(cb: (info: BellChange) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  // A bare `Event` (older code, tests) has no detail; a pre-deploy tab posts the string 'change'. Both mean false.
  const onWin = (e: Event) => cb({ remote: false, navigating: (e as CustomEvent<{ navigating?: unknown } | null>).detail?.navigating === true })
  window.addEventListener(EVENT, onWin)
  const ch = getChannel()
  const onMsg = (e: MessageEvent) => {
    const d = e.data as { navigating?: unknown } | null
    cb({ remote: true, navigating: typeof d === 'object' && d !== null && d.navigating === true })
  }
  ch?.addEventListener('message', onMsg)
  return () => {
    window.removeEventListener(EVENT, onWin)
    ch?.removeEventListener('message', onMsg)
  }
}
