'use client'
import { useState } from 'react'
import { Copy, Check } from 'lucide-react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

export function PhoneNumber({
  value,
  className = '',
  compact = false,
}: {
  value?: string | null
  className?: string
  /** Hide the copy button — just the tap-to-call link. For dense card rows
   *  (e.g. the movement tracker card) where the 8×8 copy button is too heavy. */
  compact?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  if (!value) return <span className="text-gray-400">—</span>
  const tel = value.replace(/[^\d+]/g, '')
  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      <a href={`tel:${tel}`} className="font-mono text-blue-600 hover:underline">{value}</a>
      {!compact && (
        <button type="button" aria-label="Copy number" title="Copy"
          onClick={async () => { try { await navigator.clipboard.writeText(value); setCopied(true); flashTimer.after(() => setCopied(false), 1500) } catch {} }}
          className="inline-flex h-8 w-8 items-center justify-center rounded text-gray-400 hover:text-gray-700">
          {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      )}
    </span>
  )
}
