import { toast } from 'sonner'

/**
 * Open a signed letter/proof URL in a new tab, never silently. The URL comes back after an await, so the click's
 * user-activation may have expired and the browser can refuse the tab (window.open returns null): the toast's
 * "Open <noun>" button is a fresh click and opens it. A missing URL (the read came back empty) shows `missingText`.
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
    action: { label: `Open ${noun}`, onClick: () => { window.open(url, '_blank') } },
  })
  return false
}
