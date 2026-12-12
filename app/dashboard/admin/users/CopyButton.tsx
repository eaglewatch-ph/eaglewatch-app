'use client'

import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { Copy, Check } from 'lucide-react'
import { toast } from 'sonner'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Tiny inline "copy to clipboard" icon button. Copies `value`, fires a
 * sonner toast, and briefly flips to a check. Renders nothing when there's
 * no value to copy (e.g. a missing guard code), so callers can drop it next
 * to any field unconditionally.
 */
export default function CopyButton({
  value,
  label,
  className = '',
}: {
  value: string | null | undefined
  label: string
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const trimmed = (value ?? '').trim()
  if (!trimmed) return null

  return (
    <button
      type="button"
      onClick={(e) => {
        // These rows often sit inside Links / clickable cells — don't let the
        // copy click bubble into a navigation.
        e.stopPropagation()
        e.preventDefault()
        navigator.clipboard
          .writeText(trimmed)
          .then(() => {
            setCopied(true)
            toast.success(`${label} copied`, { description: trimmed })
            flashTimer.after(() => setCopied(false), 1200)
          })
          .catch(() => toast.error(`Couldn't copy ${label.toLowerCase()}`))
      }}
      title={`Copy ${label.toLowerCase()}`}
      aria-label={`Copy ${label.toLowerCase()}`}
      className={cn(TAP_ICON_MD, `inline-flex items-center justify-center rounded p-0.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors align-middle ${className}`)}
    >
      {copied ? (
        <Check className="w-3.5 h-3.5 text-green-600" />
      ) : (
        <Copy className="w-3.5 h-3.5" />
      )}
    </button>
  )
}
