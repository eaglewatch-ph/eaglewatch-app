import { toast } from 'sonner'

/**
 * Open a signed letter/proof URL in a new tab, never silently. The URL comes back after an await, so the click's
 * user-activation may have expired and the browser can refuse the tab (window.open returns null): the toast's
 * "Open <noun>" button is a fresh click and opens it (in this tab if the browser refuses that too). A missing URL (the read came back empty) shows `missingText`.
 * Returns true only when a tab opened.
 */
export function openSignedUrl(url: string | null | undefined, missingText: string, noun: 'letter' | 'proof' | 'file' = 'letter'): boolean {
  if (!url) {
    toast.error(missingText)
    return false
  }
  if (window.open(url, '_blank')) return true
  toast.message(`Your browser blocked the new tab. Open the ${noun} here instead.`, {
    duration: 20000,
    // A fresh click usually gets the tab; if the browser refuses that too, open it in this tab rather than do nothing.
    action: { label: `Open ${noun}`, onClick: () => { if (!window.open(url, '_blank')) window.location.assign(url) } },
  })
  return false
}

/**
 * Start a file download without opening a tab. Pair it with a URL signed as an attachment (`createSignedUrl(…, { download: true })`):
 * the response downloads while this page stays put, and navigating the current tab is never blocked as a pop-up, so no pending tab is needed.
 * An empty URL (the read came back empty) shows `missingText`. Returns true when the download was started.
 */
export function startDownload(url: string | null | undefined, missingText: string): boolean {
  if (!url) {
    toast.error(missingText)
    return false
  }
  window.location.assign(url)
  return true
}

/** A blank tab opened inside the click, waiting for a signed URL that is still being minted. */
export type PendingTab = {
  /**
   * Point the waiting tab at the signed URL. Returns true when a tab shows it. A tab the browser never opened (or the user closed meanwhile)
   * falls back to `openSignedUrl`'s "Open <noun>" toast; an empty URL closes the tab and shows `missingText`.
   */
  show(url: string | null | undefined, missingText: string, noun?: 'letter' | 'proof' | 'file'): boolean
  /** Close the waiting tab without showing anything (the call failed, returned an error or was superseded). Does nothing once `show` ran. */
  cancel(): void
}

/**
 * Pop-up-safe way to open a signed URL that needs an awaited server call first. A browser lets a tab open only while the click's
 * user-activation is fresh, and a slow signing call spends it: `window.open` after the await is dropped silently. So call this
 * SYNCHRONOUSLY in the click handler (before the first await), then `show(url, …)` once the URL is back, and `cancel()` in a `finally`
 * (it is a no-op after `show`) so no failure path leaves an empty tab behind. The failure text itself stays the caller's catch (fixed text).
 */
export function openPendingTab(): PendingTab {
  let tab: Window | null = null
  try { tab = window.open('', '_blank') } catch { tab = null }
  let settled = false
  const close = () => { try { tab?.close() } catch { /* already gone */ } }
  return {
    show(url, missingText, noun = 'letter') {
      settled = true
      if (!url) {
        close()
        toast.error(missingText)
        return false
      }
      if (tab && !tab.closed) {
        try { tab.opener = null } catch { /* read-only in some browsers */ }
        tab.location.href = url
        return true
      }
      return openSignedUrl(url, missingText, noun)
    },
    cancel() {
      if (settled) return
      settled = true
      close()
    },
  }
}
