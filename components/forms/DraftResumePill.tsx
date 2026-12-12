'use client'

// Spec §4.4 / §9 item 4. List/landing-page pill inviting a guard/SA back into
// a form they left half-filled. Renders null until mounted (no SSR output) and
// whenever no draft exists for this form+user. Self-corrects when the draft is
// cleared on the same page (FlashToast after a success redirect) via the
// ew:draft-change signal, cross-tab via `storage`, and on bfcache restore via
// `pageshow`.

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { draftKey, readDraft, subscribeDraftChange } from '@/lib/forms/draft-storage'

interface Props {
  /** Storage namespace — must match what the /new form persists under. */
  formId: string
  /** Logged-in user id (from the Server Component). */
  userId: string
  /** URL of the form's /new route. */
  resumeHref: string
  /** Overrides the lead text before "· Resume". Default: "You have an unsaved draft". */
  label?: string
  /** Extra classes (e.g. spacing) merged onto the pill — only applied when it renders. */
  className?: string
}

export default function DraftResumePill({ formId, userId, resumeHref, label, className }: Props) {
  const [hasDraft, setHasDraft] = useState(false)

  useEffect(() => {
    if (!userId) return
    const key = draftKey(formId, userId)
    const check = () => setHasDraft(readDraft(key) != null)
    check()
    const unsub = subscribeDraftChange(check)
    window.addEventListener('storage', check)
    window.addEventListener('pageshow', check)
    return () => {
      unsub()
      window.removeEventListener('storage', check)
      window.removeEventListener('pageshow', check)
    }
  }, [formId, userId])

  if (!hasDraft) return null

  return (
    <Link
      href={resumeHref}
      aria-label="Resume your unsaved draft"
      className={cn(
        'inline-flex items-center gap-2 self-start rounded-full border border-blue-200 bg-blue-50 px-3.5 py-2 text-sm font-medium text-blue-900 transition-colors hover:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2',
        className,
      )}
    >
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-blue-500" />
      <span>{label ?? 'You have an unsaved draft'}</span>
      <span aria-hidden className="font-semibold underline underline-offset-2">· Resume</span>
    </Link>
  )
}
