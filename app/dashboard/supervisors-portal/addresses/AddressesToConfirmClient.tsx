'use client'

// The supervisor's address list: one card per guard update, with the full address (own guards only, the database proves the scope), what it was before,
// the "look closer" hints and the clearance line; then Confirm / Flag to HR (both ask "how did you check?"). "Done recently" lists the supervisor's own
// decisions so one can be changed (withdraw a flag, or flag a confirmed one). An admin preview is read-only: no buttons.
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { FLAG_REASON_LABELS, addressText, hasAddressText, sameAddress, type FlagReason, type RestoreOutcome, type SupervisorAddressRow } from '@/lib/accessibility/address-check/types'
import { ADDRESS_WARNING_LABELS, type AddressWarning } from '@/lib/accessibility/address-check/warnings'
import { confirmAddress, flagAddress, unflagAddress } from './actions'
import { flagEffectText, flagSavedText } from './messages'

export type AddressCardRow = SupervisorAddressRow & { warnings: AddressWarning[] }

const BASE = '/dashboard/supervisors-portal/addresses'
type How = 'knows_area' | 'interviewed'
const HOW_OPTIONS: { value: How; label: string }[] = [
  { value: 'knows_area', label: 'I know where they live' },
  { value: 'interviewed', label: 'I interviewed them' },
]
const REASON_OPTIONS = Object.keys(FLAG_REASON_LABELS) as FlagReason[]
const CLEARANCE_TEXT = {
  match: 'matches the address on the clearance',
  differs: 'is different from the address on the clearance',
  unknown: "matched the address on file then, so it can't be compared",
} as const

function statusText(r: SupervisorAddressRow): string {
  if (r.caseOpen && r.caseStatus === 'open' && r.checkStatus === 'flagged') return 'Flagged · HR is reviewing it'
  if (r.checkStatus === 'flagged') return 'Flagged'
  if (r.checkStatus === 'hr_ruled') return 'HR ruled on it'
  if (r.checkStatus === 'confirmed') return 'Confirmed'
  return 'Waiting for you'
}

function AddressCard({ row, preview, recent }: { row: AddressCardRow; preview: boolean; recent: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()
  const [busy, setBusy] = useState(false)
  const [how, setHow] = useState<How | ''>('')
  const [flagging, setFlagging] = useState(false)
  const [reason, setReason] = useState<FlagReason | ''>('')
  const [note, setNote] = useState('')

  const canAct = row.canAct && !preview
  const showAddress = row.inScope
  const openFlag = row.checkStatus === 'flagged' && row.caseStatus === 'open' && row.caseId !== null
  const changed = hasAddressText(row.before) && !sameAddress(row.before, row.sent)

  async function run(fn: () => Promise<{ ok: true; restoreOutcome?: RestoreOutcome } | { error: string }>, saved?: (outcome: RestoreOutcome | undefined) => string) {
    setBusy(true)
    let signedOut = false
    let done = false
    try {
      const r = await fn()
      noteServerReached()
      if ('error' in r) toast.error(r.error)
      else { toast.success(saved ? saved(r.restoreOutcome) : 'Saved.'); done = true }
    } catch (e) {
      signedOut = isSignedOutRejection(e)
      addBreadcrumbLazy('action.rejected', 'address-check:decision')
      toast.error(actionFailureText(e, 'Save failed — check your connection and try again.'))
    } finally {
      setBusy(false)
      // a saved decision already revalidated the page; re-read only after a refusal or a failure (which revalidated nothing)
      if (!signedOut && !done) await safeRefresh({ startTransition })
    }
  }

  const confirm = () => how && run(() => confirmAddress({ checkId: row.id, version: row.version, how }))
  const flag = () => how && reason && run(() => flagAddress({ checkId: row.id, version: row.version, reason, how, note: note.trim() || undefined }), flagSavedText)
  const unflag = () => how && row.caseId && run(() => unflagAddress({ caseId: row.caseId as string, version: row.version, how }))

  return (
    <li className={cn('space-y-2 rounded-xl border bg-card p-4 shadow-sm', row.warnings.length > 0 ? 'border-amber-300' : 'border-border')}>
      <div>
        <p className="break-words text-sm font-semibold text-foreground">
          {row.guardName ?? 'Guard'}{row.guardCode ? ` · ${row.guardCode}` : ''}
        </p>
        <p className="text-xs text-muted-foreground">{row.detachmentName ?? 'No detachment'} · sent <PhtDate instant={row.submittedAt} />{recent ? ` · ${statusText(row)}` : ''}</p>
      </div>

      {showAddress ? (
        <>
          <p className="break-words text-sm text-foreground">{addressText(row.sent)}</p>
          {changed && <p className="break-words text-xs text-muted-foreground">Changed from: {addressText(row.before)}</p>}
          {row.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-700">
              {row.warnings.map((w) => <li key={w}>{ADDRESS_WARNING_LABELS[w]}</li>)}
            </ul>
          )}
          {row.clearance && (
            <p className="text-xs text-muted-foreground">
              The address sent {CLEARANCE_TEXT[row.clearance.result]}{row.clearance.at ? <> (checked <PhtDate instant={row.clearance.at} />)</> : null}.
            </p>
          )}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">This guard is no longer in your detachments.</p>
      )}

      {canAct && (openFlag || row.checkStatus === 'waiting' || (row.checkStatus === 'confirmed' && !row.caseOpen)) && (
        <fieldset className="space-y-1" disabled={busy}>
          <legend className="text-xs font-medium text-muted-foreground">How did you check?</legend>
          {HOW_OPTIONS.map((o) => (
            <label key={o.value} className={cn('flex items-center gap-2 text-sm text-foreground', TAP_ALWAYS)}>
              {/* tap-ok: native radio — the wrapping <label> carries TAP_ALWAYS and is the real 44px target. */}
              <input type="radio" name={`how-${row.id}`} value={o.value} checked={how === o.value} onChange={() => setHow(o.value)} />
              {o.label}
            </label>
          ))}
        </fieldset>
      )}

      {canAct && flagging && (
        <div className="space-y-2 rounded-md border bg-muted p-3">
          <fieldset className="space-y-1" disabled={busy}>
            <legend className="text-xs font-medium text-muted-foreground">Why are you flagging it?</legend>
            {REASON_OPTIONS.map((k) => (
              <label key={k} className={cn('flex items-center gap-2 text-sm text-foreground', TAP_ALWAYS)}>
                {/* tap-ok: native radio — the wrapping <label> carries TAP_ALWAYS and is the real 44px target. */}
                <input type="radio" name={`reason-${row.id}`} value={k} checked={reason === k} onChange={() => setReason(k)} />
                {FLAG_REASON_LABELS[k]}
              </label>
            ))}
          </fieldset>
          <label className="block text-xs font-medium text-muted-foreground" htmlFor={`note-${row.id}`}>Private note for HR (optional; the guard never sees it)</label>
          <textarea id={`note-${row.id}`} value={note} maxLength={500} rows={2} disabled={busy} onChange={(e) => setNote(e.target.value)}
            className={cn("w-full rounded-md border border-input px-2 py-1.5 text-base md:text-sm", TAP_ALWAYS)} />
          <p className="text-xs text-muted-foreground">{flagEffectText(row)}</p>
        </div>
      )}

      {canAct && (
        <div className="flex flex-wrap gap-2">
          {flagging ? (
            <>
              <Button type="button" className={TAP_ALWAYS} disabled={busy || !how || !reason} onClick={flag}>{busy ? 'Saving…' : 'Flag to HR'}</Button>
              <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={busy} onClick={() => setFlagging(false)}>Cancel</Button>
            </>
          ) : openFlag ? (
            <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={busy || !how} onClick={unflag}>{busy ? 'Saving…' : 'Withdraw the flag'}</Button>
          ) : row.checkStatus === 'waiting' ? (
            <>
              <Button type="button" className={TAP_ALWAYS} disabled={busy || !how} onClick={confirm}>{busy ? 'Saving…' : 'Confirm'}</Button>
              <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={busy || !how} onClick={() => setFlagging(true)}>Flag to HR</Button>
            </>
          ) : row.checkStatus === 'confirmed' && !row.caseOpen ? (
            <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={busy || !how} onClick={() => setFlagging(true)}>Flag to HR instead</Button>
          ) : null}
        </div>
      )}
    </li>
  )
}

export default function AddressesToConfirmClient({ rows, tab, loadFailed, preview, query, narrowed }: {
  rows: AddressCardRow[]
  tab: 'waiting' | 'recent'
  loadFailed: boolean
  preview: boolean
  /** The portal scope params the page was opened with (an admin's ?sup=), carried to the other tab. */
  query: string
  /** The list is cut to the detachments picked in the portal, not the whole supervisor. */
  narrowed: boolean
}) {
  const recent = tab === 'recent'
  const checkFirst = rows.filter((r) => r.warnings.length > 0).length
  const href = (t: 'waiting' | 'recent') => {
    const p = new URLSearchParams(query)
    if (t === 'recent') p.set('tab', 'recent')
    const q = p.toString()
    return q ? `${BASE}?${q}` : BASE
  }
  const tabLink = (t: 'waiting' | 'recent', label: string) => (
    <Link href={href(t)} aria-current={tab === t ? 'page' : undefined}
      className={cn(TAP_ALWAYS, 'inline-flex items-center rounded px-3 py-1 font-medium', tab === t ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}>
      {label}
    </Link>
  )
  return (
    <div className="mx-auto w-full max-w-2xl space-y-4 p-4 sm:p-6">
      <div>
        <h1 className="text-lg font-bold text-foreground">Addresses to confirm{!recent && !loadFailed ? ` (${rows.length})` : ''}</h1>
        <p className="text-sm text-muted-foreground">
          The address each of your guards sent in their Accessibility update. Confirm the ones you know are right; flag the ones that look wrong or made up.
        </p>
        {!recent && checkFirst > 0 && <p className="mt-1 text-sm font-medium text-amber-700">Check first: {checkFirst}</p>}
        {narrowed && <p className="mt-1 text-sm text-muted-foreground">Showing the selected detachments only.</p>}
        {preview && <p className="mt-1 text-sm font-medium text-amber-700">Preview only: you are looking at this supervisor&apos;s list.</p>}
      </div>
      <nav aria-label="Address list view" className="inline-flex rounded-md border bg-card p-0.5 text-sm">
        {tabLink('waiting', 'To confirm')}
        {tabLink('recent', 'Done recently')}
      </nav>
      {loadFailed && <LoadFailedAlert what="the address list" />}
      {!loadFailed && rows.length === 0 && (
        <p className="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          {recent ? `Nothing decided in the last 15 days, and no flag is waiting for HR${narrowed ? ' in the selected detachments' : ''}.` : (narrowed ? 'No address is waiting in the selected detachments.' : 'No address is waiting for you.')}
        </p>
      )}
      <ul className="space-y-3">
        {rows.map((r) => <AddressCard key={`${r.id}:${r.version}`} row={r} preview={preview} recent={recent} />)}
      </ul>
    </div>
  )
}
