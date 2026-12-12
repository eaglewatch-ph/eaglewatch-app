// Browser clipboard helpers for UIRs. `copyUir` writes plain text, or — in
// email mode — a rich ClipboardItem (text/html + text/plain) so a Gmail
// paste is formatted, with a writeText fallback when ClipboardItem/write is
// unavailable (older browsers / insecure context). Throws on failure so the
// caller can toast.
'use client'

import { formatUirForCopy, type UirForCopy } from './format-uir-copy'

export type CopyMode = 'text' | 'email'

export function uirDeepLink(id: string): string {
  const path = `/dashboard/reports/securityassistant/uir/${id}`
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${path}`
  }
  return path
}

// Path to the server-rendered single-UIR PDF (Phase 4). Relative on purpose —
// same-origin navigation; the nodejs route streams it inline.
export function uirPdfHref(id: string): string {
  return `/api/uir/${id}/pdf`
}

export async function copyUir(uir: UirForCopy, mode: CopyMode): Promise<void> {
  const text = formatUirForCopy(uir, 'text')
  if (mode === 'text') {
    await navigator.clipboard.writeText(text)
    return
  }
  const html = formatUirForCopy(uir, 'html')
  const canRich =
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function'
  if (canRich) {
    const item = new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
    })
    await navigator.clipboard.write([item])
  } else {
    await navigator.clipboard.writeText(text)
  }
}
