'use client'

import { useEffect, useState, useTransition } from 'react'
import { searchEmployees, type EmployeeSearchResult } from '@/lib/employee-search'
import { getSupervisorAssignmentsForEmployee, promoteGuardToSupervisor, type SupervisorAssignmentLite } from '@/lib/employees/reclassify'
import { RECLASSIFY_UNCONFIRMED_MESSAGE, SLOT_REMOVAL_WARNING, SUPERVISOR_SLOT_TITLES, currentSlotsText, skipReasonText, slotsRemovedText, type PromotionPosition } from '@/lib/employees/reclassify-pure'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import type { PromotedExpected } from '@/lib/employees/reclassify'
import { saveSupervisorAssignment, type AssignmentValues } from './mutations'

interface Props {
  detachmentId: string
  /** Today in PHT, from the server: the default "from which date?". */
  today: string
  onClose: () => void
  onPromoted?: (employee: { id: string; full_name: string; guard_code: string | null; targetType: 'supervisor' | 'sa'; position: PromotionPosition; status: string | null }) => void
}

const START_KEPT = 'They held this position here until today, so the old start date was kept. Press Edit to change it.'
const DETAILS_NOT_SAVED = 'Promoted and added. The shift and dates were not saved. Press Edit to add them.'

/** The promotion stands but the second step was refused: `reason` is the refusal's own text ("Not saved. …"), without its opening words. */
const refusedText = (reason: string) => `Promoted and added. The shift and dates were not saved. ${reason.replace(/^Not saved\. /, '')}`

export default function PromoteGuardModal({ detachmentId, today, onClose, onPromoted }: Props) {
  const [shift, setShift] = useState('')
  const [since, setSince] = useState(today)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<EmployeeSearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [picked, setPicked] = useState<EmployeeSearchResult | null>(null)
  const [position, setPosition] = useState<PromotionPosition>('Supervisor Reliever')
  const targetType = position === 'Security Assistant' ? 'sa' : 'supervisor'
  const [reason, setReason] = useState('')
  const [updateLogin, setUpdateLogin] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [assignments, setAssignments] = useState<SupervisorAssignmentLite[]>([])
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  // The promotion deletes every detachment slot the guard holds (all detachments, not just this one), so the warning names them, like
  // Change role does. Advisory: an empty or failed read leaves the generic warning.
  useEffect(() => {
    setAssignments([])
    if (!picked) return
    let live = true
    getSupervisorAssignmentsForEmployee(picked.id).then((a) => { if (live) setAssignments(a) }).catch(() => {})
    return () => { live = false }
  }, [picked])

  async function runSearch(q: string) {
    setQuery(q)
    if (q.trim().length < 2) { setResults([]); return }
    setSearching(true)
    try {
      const rows = await searchEmployees(q, { employeeTypes: ['guard'], limit: 20, excludePlaceholders: true })
      setResults(rows)
    } finally {
      setSearching(false)
    }
  }

  // Warn if the guard looks actively deployed (cheap heuristic: status not 'reserve').
  const activeWarning = picked && picked.status && picked.status !== 'reserve'

  /** The second step: the shift and the dates. Null when saved, else the text to show. `keepStart`: the dates are left as they are. */
  async function saveDetails(employeeId: string, seen: PromotedExpected | null, keepStart: boolean): Promise<string | null> {
    if (!seen) return DETAILS_NOT_SAVED
    const values: AssignmentValues = {}
    if (shift && targetType !== 'sa') values.shift = shift
    if (since && !keepStart) {
      values.position_since = since
      if (!seen.supervisor_since) values.supervisor_since = since
    }
    if (Object.keys(values).length === 0) return null
    const expected = Object.fromEntries(Object.keys(values).map((k) => [k, seen[k as keyof PromotedExpected]]))
    try {
      const res = await saveSupervisorAssignment({ detachmentId, employeeId, expected, values })
      if (!('error' in res)) return null
      if (res.reread) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return refusedText(res.error)
    } catch (e) {
      if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e
      addBreadcrumbLazy('action.rejected', 'detachment-supervisors:promote-details')
      if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return DETAILS_NOT_SAVED
    }
  }

  function confirm() {
    if (!picked || !reason.trim()) return
    setError(null)
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof promoteGuardToSupervisor>>
      try {
        res = await promoteGuardToSupervisor({
          employeeId: picked.id, position, reason: reason.trim(), detachmentId, updateLoginAccess: updateLogin,
        })
      } catch (e) {
        if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_REDIRECT')) throw e
        // A rejection says nothing about whether the RPC committed, so no "nothing was changed" claim; refresh once to show the truth.
        addBreadcrumbLazy('action.rejected', 'detachment-supervisors:promote-guard')
        setError(actionFailureText(e, RECLASSIFY_UNCONFIRMED_MESSAGE))
        // Awaited inside the transition (`pending` locks the dialog until it settles). This dialog's fields are local state, not seeded from props, so
        // the page refresh behind it cannot wipe what is typed; an unreachable server says the typed reason is still here.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // The server answered. A returned error revalidated nothing, so a refresh owed by an earlier rejected call (the promotion may have landed)
      // runs on every exit below: a returned error (the uncertain one included), and the ok path, which closes the dialog (an owed refresh
      // survives the unmount: the hook hands it to the settler).
      const refreshOwed = noteServerReached()
      if ('error' in res) {
        setError(res.error)
        // An uncertain failure may follow a committed change: repaint once so the page shows the truth.
        if (res.uncertain || refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      if (refreshOwed) void safeRefresh()
      const skipped = res.data.accounts.filter((a) => a.status === 'skipped')
      const notes: string[] = []
      if (res.data.slotsRemoved.length > 0) notes.push(slotsRemovedText(res.data.slotsRemoved.length))
      if (skipped.length > 0) {
        notes.push(`${skipped.length} login account${skipped.length === 1 ? ' was' : 's were'} left unchanged: ${skipped.map((a) => `${a.email ?? 'an account'} ${skipReasonText(a.reason ?? '')}`).join('; ')}.`)
      }
      if (notes.length > 0) toast.message(`Promoted. ${notes.join(' ')}`)
      // A continued period keeps its real start unless the user picked another date: the pre-filled today would erase the days before it.
      const keepStart = res.data.periodKept && since === today
      const notSaved = await saveDetails(picked.id, res.data.expected, keepStart)
      if (notSaved) toast.warning(notSaved)
      else if (keepStart) toast.message(START_KEPT)
      onPromoted?.({ id: picked.id, full_name: picked.full_name, guard_code: picked.guard_code, targetType, position, status: picked.status })
      onClose()
    })
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Promote a guard to supervisor</DialogTitle>
          <DialogDescription>
            Search for a guard, then promote them to a supervisory role at this detachment.
          </DialogDescription>
        </DialogHeader>

        {!picked ? (
          <div className="space-y-3">
            <Input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => runSearch(e.target.value)}
              placeholder="Search a guard by name or guard code…"
              className={TAP_MD}
            />
            <div className="max-h-64 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-md">
              {searching && <p className="px-3 py-2 text-sm text-gray-400">Searching…</p>}
              {!searching && query.trim().length >= 2 && results.length === 0 && (
                <p className="px-3 py-2 text-sm text-gray-400">No guards found.</p>
              )}
              {results.map((r) => (
                <button key={r.id} type="button" onClick={() => setPicked(r)}
                  className={cn(TAP_MD, 'block w-full text-left px-3 py-2 text-sm hover:bg-blue-50')}>
                  {r.full_name}{r.guard_code ? ` · #${r.guard_code}` : ''}
                  <span className="ml-2 text-xs text-gray-400">{r.detachment_name ?? '—'}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="text-sm text-gray-700">
              Promote <span className="font-semibold">{picked.full_name}</span>
              {picked.guard_code ? ` (#${picked.guard_code})` : ''} from <b>Guard</b> →{' '}
              <b>{targetType === 'sa' ? 'Security Assistant' : 'Supervisor'}</b>?
            </div>
            <div className="space-y-1">
              <Label htmlFor="promote-position">Position</Label>
              <select
                id="promote-position"
                value={position}
                onChange={(e) => setPosition(e.target.value as PromotionPosition)}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-2 text-base md:text-sm')}
              >
                {[...SUPERVISOR_SLOT_TITLES, 'Security Assistant'].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            {targetType !== 'sa' && (
              <div className="space-y-1">
                <Label htmlFor="promote-shift">Shift</Label>
                <select id="promote-shift" value={shift} onChange={(e) => setShift(e.target.value)}
                  className={cn(TAP_SELECT_MD, 'w-full border rounded-md px-2 text-base md:text-sm')}>
                  <option value="">—</option>
                  <option value="DS">Day</option>
                  <option value="NS">Night</option>
                </select>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="promote-since">From which date?</Label>
              <Input id="promote-since" type="date" max={today} value={since} onChange={(e) => setSince(e.target.value)} className={TAP_MD} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="promote-reason">Reason (required)</Label>
              <Textarea
                id="promote-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
              />
            </div>
            <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
              {/* tap-ok: the wrapping label (TAP_MD) is the real tap target */}
              <input type="checkbox" className="mt-1" checked={updateLogin} onChange={(e) => setUpdateLogin(e.target.checked)} />
              <span>
                Also update their login access
                <span className="block text-xs text-gray-500">Gives any linked login account the matching Supervisor / SA roles. Accounts that cannot be changed are left alone and reported.</span>
              </span>
            </label>
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
              {SLOT_REMOVAL_WARNING}
              {assignments.length > 0 && <> {currentSlotsText(assignments)}</>}
            </p>
            {activeWarning && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                Heads-up: this guard&apos;s status is <b>{picked.status}</b> — make sure they aren&apos;t actively manning a post.
              </p>
            )}
            {error && <p className="text-sm text-red-600">{error}</p>}
            <div className="flex justify-between gap-2 pt-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => setPicked(null)} className={TAP_MD}>
                ← Back
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" onClick={onClose} className={TAP_MD}>
                  Cancel
                </Button>
                <Button type="button" size="sm" onClick={confirm} disabled={pending || !reason.trim()} className={TAP_MD}>
                  {pending ? 'Promoting…' : 'Promote'}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
