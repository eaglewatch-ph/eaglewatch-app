'use client'

import { Suspense, useEffect, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'
import { clearDraftsForFlash } from '@/lib/forms/flash-draft-clear'

const MESSAGES: Record<string, { kind: 'success' | 'info' | 'error'; text: string }> = {
  // Reports
  soundoff_submitted:            { kind: 'success', text: 'Sound-off submitted.' },
  uir_submitted:                 { kind: 'success', text: 'Unusual Incident Report submitted.' },
  critical_incident_submitted:   { kind: 'success', text: 'Critical Incident Report submitted.' },
  inspection_submitted:          { kind: 'success', text: 'Inspection report submitted.' },
  accessibility_submitted:       { kind: 'success', text: 'Accessibility report submitted.' },
  sa_insp_det_mcdo_submitted:    { kind: 'success', text: 'Inspection report submitted.' },
  sa_insp_det_ps_submitted:      { kind: 'success', text: 'Inspection report submitted.' },
  sa_insp_sp_mcdo_submitted:     { kind: 'success', text: 'Inspection report submitted.' },
  sa_insp_sp_ps_submitted:       { kind: 'success', text: 'Inspection report submitted.' },
  sa_other_activity_submitted:   { kind: 'success', text: 'Activity report submitted.' },
  beyond12_submitted:            { kind: 'success', text: 'Report submitted.' },
  beyond12_sent:                 { kind: 'success', text: 'Report sent.' },
  sa_soundoff_submitted:         { kind: 'success', text: 'Sound-off submitted.' },
  // Sound-off delete refused by the payroll-period lock (deleteGuardSoundoff redirects here: a thrown
  // server-action error is redacted in production). Wording = periodLockMessage() in lib/dtr-scope.ts.
  soundoff_period_closed:        { kind: 'error',   text: 'Payroll period is closed. Ask an admin to reopen it.' },
  soundoff_period_unknown:       { kind: 'error',   text: "Couldn't check the payroll period — try again." },
  // Sound-off delete refused by the closed-store neighbour check (deleteGuardSoundoff redirects here, same reason). Wording = NEIGHBOUR_NOT_SERVED_ERROR /
  // SERVED_CHECK_UNAVAILABLE in app/dashboard/reports/guard/soundoff/actions.ts.
  soundoff_neighbour_not_served: { kind: 'error',   text: 'This change would move another sound-off of this guard onto a day its store was closed. Fix or move that entry first.' },
  // Staff delete refused by the neighbourhood rule (R1-F2). Wording = SOUNDOFF_DELETE_OTHER_SITE in lib/soundoff/staff-write-access.ts.
  soundoff_delete_other_site:    { kind: 'error',   text: "This sound-off can't be deleted from here: removing it would also change this guard's records at another site. Ask an admin to delete it." },
  soundoff_served_check_unavailable: { kind: 'error', text: "Couldn't check whether this detachment was in service on that date — try again." },
  // Another writer held this guard's lock (History delete, `busy`). Wording = LOCKED_WRITE_BUSY in lib/soundoff/locked-write.ts.
  soundoff_write_busy:           { kind: 'error',   text: "Another change to this guard's sound-offs was in progress. Try again in a moment." },
  soundoff_end_locked:           { kind: 'error',   text: "This End of Duty can no longer be changed here. Ask your SA to correct it." },
  soundoff_start_has_end:        { kind: 'error',   text: "This Start of Duty has an End of Duty after it, so it can't be deleted here. Ask your SA." },
  soundoff_report_pending:       { kind: 'error',   text: "Review the guard's pending report first, then correct the hours." },
  // Master-list edits
  saved:                         { kind: 'success', text: 'Saved.' },
  deleted:                       { kind: 'success', text: 'Deleted.' },
  // Generic
  ok:                            { kind: 'success', text: 'Done.' },
}

function FlashToastInner() {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const flash = params.get('flash')
  const draftScope = params.get('draft_scope')
  // The last flash value acted on. This component is mounted once in the dashboard layout and survives a same-route server-action
  // redirect (only ?flash= changes), so the effect follows the value; the ref keeps one value from firing twice (StrictMode's second
  // effect run, the re-render when the strip lands, a new writeParams identity). Cleared when the param is gone so the same key can fire again.
  const handled = useRef<string | null>(null)

  useEffect(() => {
    if (!flash) { handled.current = null; return }
    if (handled.current === flash) return
    handled.current = flash

    // Landing with a success flash is the server-truthful signal that the
    // submit completed — clear the matching form's draft(s) (PWA PR4).
    // `draft_scope` (Beyond 12: `det:<id>`) narrows the clear to the one record the redirect confirms.
    clearDraftsForFlash(flash, draftScope)

    const msg = MESSAGES[flash]
    if (msg) {
      if (msg.kind === 'error') toast.error(msg.text)
      else if (msg.kind === 'info') toast.info(msg.text)
      else toast.success(msg.text)
    }

    // Strip the flash param to avoid replaying on back/refresh.
    writeParams((sp) => { sp.delete('flash'); sp.delete('draft_scope') })
  }, [flash, draftScope, writeParams])

  return null
}

/**
 * Reads the ?flash=<key> query param, fires the matching Sonner toast, then
 * strips the param from the URL so a refresh won't re-fire the toast.
 *
 * Add new flash keys to MESSAGES above and have the server action redirect
 * with `?flash=<key>`. Wrapped in Suspense because Next 15 requires
 * useSearchParams under a Suspense boundary.
 */
export default function FlashToast() {
  return (
    <Suspense fallback={null}>
      <FlashToastInner />
    </Suspense>
  )
}
