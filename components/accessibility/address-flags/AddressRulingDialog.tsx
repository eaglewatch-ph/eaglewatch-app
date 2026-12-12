'use client'

// HR's review screen for one guard's address: the address on file now, the one before, the one flagged / sent, the checker's reason and private note,
// the clearance line, the "look closer" hints and the history; then the buttons the database allows for this case (action matrix: an open flag
// that is disputed offers "Address is correct" and "Type the correct address"; any other flag offers Keep old, Accept flagged and Type; a waiting
// update offers Confirm, Keep old and Type). `expected` always carries the address shown here, so a change since the page loaded is refused.
import { useEffect, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption } from '@/lib/option-lists/types'
import { PhtDate } from '@/components/datetime/PhtDate'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  FLAG_REASON_LABELS, HOW_CHECKED_LABELS, RESTORE_OUTCOME_LABELS, HR_WHY_LABELS, addressText, hasAddressText, sameAddress, type AddressLines, type HrAddressRow,
} from '@/lib/accessibility/address-check/types'
import { addressWarnings, ADDRESS_WARNING_LABELS, isUnplaceableCity } from '@/lib/accessibility/address-check/warnings'
import { historyLine, type HistoryEvent } from '@/lib/accessibility/address-check/status'
import { hrDecideAddress, loadAddressHistory, ruleAddressCase } from '@/app/dashboard/admin/address-flags/actions'

const CLEARANCE_TEXT = {
  match: 'matches the address on the clearance',
  differs: 'is different from the address on the clearance',
  unknown: "matched the address on file then, so it can't be compared",
} as const

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border bg-muted/40 p-3">
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <div className="mt-1 break-words text-sm text-foreground">{children}</div>
    </div>
  )
}

export default function AddressRulingDialog({ row, cityOptions, cityDegraded, onClose }: {
  row: HrAddressRow | null
  cityOptions: ManagedOption[]
  cityDegraded: boolean
  onClose: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()
  const [busy, setBusy] = useState(false)
  const [typing, setTyping] = useState(false)
  const [typed, setTyped] = useState({ street: '', barangay: '', city: '' })
  const [history, setHistory] = useState<HistoryEvent[] | 'loading' | 'failed'>('loading')

  // A fresh row starts clean: the typed form is prefilled with what is on file, and the history is read for THIS guard. The reset is keyed on the row's id, its
  // decision version and the address on file, never on the row object: a refused save re-reads the list and hands back a new object for the SAME row, and that must keep
  // what HR typed (a changed version or address is a real change and does reset it).
  const rowId = row?.id ?? null
  const rowVersion = row?.version ?? null
  const employeeId = row?.employeeId ?? null
  const onFile = row?.current
  const onFileStreet = onFile?.street ?? ''
  const onFileBarangay = onFile?.barangay ?? ''
  const onFileCity = onFile?.city ?? ''
  useEffect(() => {
    if (rowId === null || employeeId === null) return
    setTyping(false)
    setTyped({ street: onFileStreet, barangay: onFileBarangay, city: onFileCity })
    setHistory('loading')
    let live = true
    loadAddressHistory({ employeeId })
      .then((r) => { if (live) setHistory('events' in r ? r.events : 'failed') })
      .catch(() => { if (live) setHistory('failed') })
    return () => { live = false }
  }, [rowId, rowVersion, employeeId, onFileStreet, onFileBarangay, onFileCity])

  if (!row) return null
  const isCase = row.caseId !== null
  const disputed = row.restoreOutcome === 'disputed'
  const expected: AddressLines = row.current
  const warnings = addressWarnings(row.sent, { sharedCount: row.sharedCount, detachmentAddress: row.detachmentAddress, unplaceable: isUnplaceableCity(row.sent.city) })
  const canKeepOld = hasAddressText(row.restore) && !disputed
  const typedReady = typed.street.trim() !== '' && typed.city.trim() !== ''

  async function run(fn: () => Promise<{ ok: true } | { error: string }>) {
    setBusy(true)
    let signedOut = false
    let done = false
    try {
      const r = await fn()
      noteServerReached()
      if ('error' in r) toast.error(r.error)
      else { toast.success('Saved.'); done = true }
    } catch (e) {
      signedOut = isSignedOutRejection(e)
      addBreadcrumbLazy('action.rejected', 'address-flags:ruling')
      toast.error(actionFailureText(e, 'Save failed — check your connection and try again.'))
    } finally {
      setBusy(false)
      // a saved ruling already revalidated the page (the action's response carries the new render): re-read only after a refusal or a failure, which revalidated nothing
      if (!signedOut && !done) await safeRefresh({ startTransition })
    }
    if (done) onClose()
  }

  const ruleCase = (ruling: 'keep_old' | 'accept_flagged' | 'address_correct') =>
    run(() => ruleAddressCase({ caseId: row.caseId as string, ruling, expected }))
  const decide = (ruling: 'confirm' | 'keep_old') => run(() => hrDecideAddress({ checkId: row.id, version: row.version, ruling, expected }))
  const saveTyped = () => run(() => isCase
    ? ruleAddressCase({ caseId: row.caseId as string, ruling: 'typed', expected, ...typed })
    : hrDecideAddress({ checkId: row.id, version: row.version, ruling: 'typed', expected, ...typed }))
  const inputCls = cn(TAP_MD, 'w-full rounded-md border bg-background px-2 py-1.5 text-base md:text-sm')

  return (
    <Dialog open onOpenChange={(v) => { if (!v && !busy) onClose() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isCase ? 'Review flagged address' : 'Check this address'}</DialogTitle>
          <DialogDescription className="break-words">
            {row.guardName ?? 'Guard'} · {row.guardCode ?? '—'} · {row.detachmentName ?? 'No detachment'} · sent <PhtDate instant={row.submittedAt} />
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <Block title="Address on file now">{addressText(row.current)}</Block>
          <Block title={isCase ? 'Flagged address (what the guard sent)' : 'Address the guard sent'}>{addressText(row.sent)}</Block>
          <Block title="Address before the guard's changes">
            {addressText(row.restore)}
            {row.restoreNeverChecked && hasAddressText(row.restore) && <span className="block text-xs text-muted-foreground">This earlier address was never checked either, so look at both.</span>}
          </Block>
          {isCase && row.restoreOutcome && <p className="text-sm text-foreground">{RESTORE_OUTCOME_LABELS[row.restoreOutcome]}.</p>}
          {isCase && (
            <Block title="Flag">
              {row.flagReason ? FLAG_REASON_LABELS[row.flagReason] : 'Flagged'}
              {row.howChecked ? ` · ${HOW_CHECKED_LABELS[row.howChecked]}` : ''}
              {row.flaggedByName ? ` · by ${row.flaggedByName}` : ''}
              {row.flagNote && <span className="mt-1 block text-xs text-muted-foreground">Private note (only HR sees this): {row.flagNote}</span>}
            </Block>
          )}
          {!isCase && row.why && <p className="text-sm text-foreground">{HR_WHY_LABELS[row.why]}.</p>}
          {row.clearance && (
            <p className="text-sm text-foreground">
              The address sent {CLEARANCE_TEXT[row.clearance.result]}{row.clearance.at ? <> (checked <PhtDate instant={row.clearance.at} />)</> : null}.
            </p>
          )}
          {warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-sm text-warning-fg">
              {warnings.map((w) => <li key={w}>{ADDRESS_WARNING_LABELS[w]}</li>)}
            </ul>
          )}
          <div>
            <p className="text-xs font-medium text-muted-foreground">History</p>
            {history === 'loading' && <p className="text-sm text-muted-foreground" role="status">Loading the history…</p>}
            {history === 'failed' && <p className="text-sm text-danger-fg" role="alert">Couldn&apos;t load the history.</p>}
            {Array.isArray(history) && history.length === 0 && <p className="text-sm text-muted-foreground">Nothing yet.</p>}
            {Array.isArray(history) && history.length > 0 && (
              <ul className="space-y-0.5 text-sm">
                {history.slice(0, 8).map((e) => <li key={e.id} className="break-words"><span className="text-muted-foreground"><PhtDate instant={e.at} /></span> · {historyLine(e)}</li>)}
              </ul>
            )}
          </div>

          {typing && (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Label htmlFor="flags-street" className="text-xs text-muted-foreground">House no. / Street (required)</Label>
                <input id="flags-street" type="text" maxLength={200} value={typed.street} className={inputCls} onChange={(e) => setTyped({ ...typed, street: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="flags-barangay" className="text-xs text-muted-foreground">Barangay</Label>
                <input id="flags-barangay" type="text" maxLength={100} value={typed.barangay} className={inputCls} onChange={(e) => setTyped({ ...typed, barangay: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="flags-city" className="text-xs text-muted-foreground">City (required)</Label>
                <OptionListCombobox listKey="city" id="flags-city" ariaLabel="City" placeholder="— Select city —" options={cityOptions}
                  value={typed.city} onChange={(v) => setTyped({ ...typed, city: v })} canAdd={false} canManage={false} degraded={cityDegraded} required />
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={onClose}>Close</Button>
          {typing ? (
            <>
              <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setTyping(false)}>Back</Button>
              <Button type="button" className={TAP_MD} disabled={busy || !typedReady} onClick={saveTyped}>{busy ? 'Saving…' : 'Save this address'}</Button>
            </>
          ) : (
            <>
              {isCase && disputed && <Button type="button" className={TAP_MD} disabled={busy} onClick={() => ruleCase('address_correct')}>Address is correct</Button>}
              {isCase && !disputed && canKeepOld && <Button type="button" className={TAP_MD} disabled={busy} onClick={() => ruleCase('keep_old')}>Keep the old address</Button>}
              {isCase && !disputed && <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => ruleCase('accept_flagged')}>Accept the flagged address</Button>}
              {!isCase && <Button type="button" className={TAP_MD} disabled={busy} onClick={() => decide('confirm')}>Confirm this address</Button>}
              {!isCase && hasAddressText(row.restore) && !sameAddress(row.restore, row.sent) && <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => decide('keep_old')}>Keep the old address</Button>}
              <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setTyping(true)}>Type the correct address</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
