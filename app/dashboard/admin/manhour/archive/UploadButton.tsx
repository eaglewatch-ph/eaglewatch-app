'use client'

import { useState } from 'react'
import { Upload } from 'lucide-react'
import UploadDialog from './UploadDialog'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

type Props = {
  /** primary = solid indigo (page header); soft = tinted (empty-state CTA). */
  variant?: 'primary' | 'soft'
  label?: string
}

/**
 * Self-contained Upload action: a button + its own UploadDialog. Rendered both
 * in the page header and in the first-run empty state, so either entry point
 * opens the same flow without sharing state across components.
 *
 * onUploaded fires after a file landed AND after a rejected record call (the row may exist), so the repaint goes through useSafeRefresh.
 */
export default function UploadButton({ variant = 'primary', label = 'Upload document' }: Props) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)

  const cls =
    variant === 'primary'
      ? 'bg-indigo-600 text-white hover:bg-indigo-700 shadow-sm'
      : 'border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(`inline-flex shrink-0 items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1 ${cls}`, TAP_MD)}
      >
        <Upload className="h-4 w-4" aria-hidden />
        {label}
      </button>
      <UploadDialog open={open} onClose={() => setOpen(false)} onUploaded={() => void safeRefresh()} />
    </>
  )
}
