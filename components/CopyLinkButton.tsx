'use client'

import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { Link as LinkIcon, Check } from 'lucide-react'
import { toast } from 'sonner'

/**
 * Copies the absolute URL for an in-app `path` (origin resolved in the
 * browser) to the clipboard and fires a success/error sonner toast. Shared
 * by `CopyLinkButton` below and any other "copy a deep link" action (e.g.
 * the AWOL Notices row menu's "Copy case link").
 */
export async function copyAppLink(path: string, label = 'Link'): Promise<boolean> {
  const url = `${window.location.origin}${path}`
  try {
    await navigator.clipboard.writeText(url)
    toast.success(`${label} copied`, { description: url })
    return true
  } catch {
    toast.error(`Couldn't copy ${label.toLowerCase()}`)
    return false
  }
}

/**
 * Tiny inline "copy page link" icon button. Copies the absolute URL for an
 * in-app `path` (origin resolved in the browser), fires a sonner toast, and
 * briefly flips to a check — same interaction pattern as the users page's
 * CopyButton, but for shareable deep links instead of raw field values.
 */
export default function CopyLinkButton({
  path,
  label = 'Link',
  className = '',
}: {
  /** In-app path (starts with /) — the browser origin is prepended on copy. */
  path: string
  /** Used in the tooltip + toast, e.g. "Movement link". */
  label?: string
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  return (
    <button
      type="button"
      onClick={(e) => {
        // These buttons often sit inside Links / clickable cells — don't let
        // the copy click bubble into a navigation.
        e.stopPropagation()
        e.preventDefault()
        copyAppLink(path, label).then((ok) => {
          if (!ok) return
          setCopied(true)
          flashTimer.after(() => setCopied(false), 1200)
        })
      }}
      title={`Copy ${label.toLowerCase()}`}
      aria-label={`Copy ${label.toLowerCase()}`}
      className={`inline-flex items-center justify-center rounded p-0.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors align-middle ${className}`}
    >
      {copied ? (
        <Check className="w-3.5 h-3.5 text-green-600" />
      ) : (
        <LinkIcon className="w-3.5 h-3.5" />
      )}
    </button>
  )
}
