'use client'

// app/dashboard/reports/securityassistant/soundoff/[id]/FixEntry.tsx
//
// The "Fix" entry point on the sound-off detail page: opens the same Fix dialog the Open duties tab uses. The SERVER decides
// whether to draw it (correctionControlsVisible AND classifyTargetOpenDuty said `open`) and hands over plain data; an
// `unavailable` classification is shown as a muted note, never hidden silently.
//
// After a Trash fix this very page would 404 (it filters deleted_at IS NULL), so the admin is sent to the Corrections page
// with an immediate router.push (NO router.refresh). The push is what prevents the 404: the action's own response re-renders the
// route the user is standing on whether or not that path was revalidated (hard-rules h21, probed on Next 16.4.3), so skipping the
// revalidate would not. For every other kind the response already carries the fresh render of this page.
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import SoundoffFixDialog, { type FixApplied, type FixTarget } from '@/components/reports/sa-payroll/SoundoffFixDialog'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'

export const FIX_UNAVAILABLE_NOTE = "Couldn't check whether this is an open duty — reload to retry."

export type FixEntryCheck = { state: 'open'; target: FixTarget } | { state: 'unavailable' }

export default function FixEntry({ check, nowMs }: { check: FixEntryCheck; nowMs: number }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)

  if (check.state === 'unavailable') {
    return <p role="status" className="text-xs text-gray-500">{FIX_UNAVAILABLE_NOTE}</p>
  }

  function applied(r: FixApplied) {
    if (r.kind === 'trash') router.push(correctionsHref({ sa: r.saId, soundoff: r.soundoffId }))
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn('inline-flex items-center rounded-lg border border-gray-300 bg-white px-4 py-1.5 text-sm font-medium text-gray-800 transition-colors hover:bg-gray-50', TAP_ALWAYS)}
      >
        Fix
      </button>
      {open && <SoundoffFixDialog target={check.target} nowMs={nowMs} onClose={() => setOpen(false)} onApplied={applied} />}
    </>
  )
}
