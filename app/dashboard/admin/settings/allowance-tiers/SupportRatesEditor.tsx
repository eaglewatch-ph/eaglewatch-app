// app/dashboard/admin/settings/allowance-tiers/SupportRatesEditor.tsx
'use client'

import { useState, useTransition } from 'react'
import { flushSync } from 'react-dom'
import { OctagonAlert } from 'lucide-react'
import { saveSupportRates } from './actions'
import { SUPPORT_POSITIONS } from '@/lib/allowance/types'
import { parseSupportRate, type SupportRates } from '@/lib/allowance/support-rates'
import { tierPeso } from '@/lib/allowance/tier-draft'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  /** null = the rates read did not come back. */
  rates: SupportRates | null
  canEdit?: boolean
}

const inputId = (position: string) => `support-rate-${position.replace(/\s+/g, '-')}`

function shownRate(raw: string | undefined): string {
  const rate = parseSupportRate(raw ?? '')
  if (!rate.ok) return raw ?? ''
  return rate.value === null ? 'Not set' : tierPeso(rate.value)
}

// The form stays mounted over a later read that does not come back, so the typed draft and the save's message survive; it
// never mounts before a first good read, where empty boxes would delete the rates on save.
export default function SupportRatesEditor({ rates, canEdit }: Props) {
  const [last, setLast] = useState(rates)
  if (rates && rates !== last) setLast(rates)
  const read = rates ?? last
  const alert = <LoadFailedAlert what="the support role rates" />
  if (!read) return alert
  return (
    <div className="space-y-3">
      {!rates && alert}
      <RatesForm rates={read} canEdit={canEdit} readDown={!rates} />
    </div>
  )
}

function RatesForm({ rates, canEdit = true, readDown }: { rates: SupportRates; canEdit?: boolean; readDown: boolean }) {
  const positions = [...SUPPORT_POSITIONS]
  const [draft, setDraft] = useState<Record<string, string>>(
    Object.fromEntries(positions.map((p) => [p, rates[p] ?? ''])),
  )
  // Save clears every blank box, so newly loaded rates must reach the boxes: one still holding the `base` amount (last
  // loaded, or last saved) takes the new one, one the person changed keeps their text. Amounts are compared parsed, so
  // "1,500" matches a stored "1500". `seen` only notices a new read.
  const [seen, setSeen] = useState(rates)
  const [base, setBase] = useState<Partial<Record<string, string>>>(rates)
  if (rates !== seen) {
    const amount = (raw = '') => {
      const rate = parseSupportRate(raw)
      return rate.ok ? rate.value : raw
    }
    setSeen(rates)
    setBase(rates)
    setDraft(Object.fromEntries(positions.map((p) => [p, amount(draft[p]) === amount(base[p]) ? rates[p] ?? '' : draft[p]])))
  }
  const [showErrors, setShowErrors] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const savedMsgTimer = useResetTimer()
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  const isBad = (p: string) => !parseSupportRate(draft[p] ?? '').ok

  const handleSave = () => {
    savedMsgTimer.cancel()
    setError(null); setSavedMsg(null)
    const bad = positions.find(isBad)
    if (bad) {
      flushSync(() => setShowErrors(true))
      document.getElementById(inputId(bad))?.focus()
      return
    }
    setShowErrors(false)
    // saveSupportRates no longer revalidatePath: this handler is the one repaint. The action upserts
    // before it deletes cleared keys, so a returned error (or a rejection) can follow a committed
    // write: repaint on those paths too (a returned error repaints probed, in the finally; a REJECTION repaints probed, h34, with the unsaved-edits wording).
    startTransition(async () => {
      let repaint = false
      try {
        const result = await saveSupportRates(draft)
        noteServerReached() // the server answered: drop a stale connection toast; every path below repaints (an owed refresh included)
        if ('error' in result) { setError(result.error); repaint = true; return }
        setBase(draft) // stored now: no longer an unsaved edit
        setSavedMsg('Saved.')
        await safeRefresh({ startTransition }) // awaited: the form stays locked until the refreshed page lands
        savedMsgTimer.after(() => setSavedMsg(null), 2500)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'allowance-tiers:save-support-rates')
        setError(actionFailureText(e, 'Save failed — check your connection and try again. The rates may already be saved.'))
        // Awaited inside the transition: the form stays locked until the refresh is decided.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        // a returned error (the action answered): the form still holds the user's edits, so a failed probe says "your changes are still here"
        if (repaint) await safeRefresh({ startTransition, message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  return (
    <Panel title="Support role rates">
      <p className="mb-3 text-sm text-muted-foreground">
        Safety Marshal and CCTV hold a fixed post, so they are not paid by tier. These are the usual amounts; a site&apos;s
        own amount wins.{canEdit && ' Leave a box blank to clear it.'}
      </p>

      {!canEdit ? (
        <dl className="space-y-1 text-sm">
          {positions.map((p) => (
            <div key={p} className="flex flex-wrap gap-x-2">
              <dt className="text-muted-foreground">{p}:</dt>
              <dd className="min-w-0 break-words font-medium">{shownRate(rates[p])}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            {positions.map((p) => {
              const bad = showErrors && isBad(p)
              return (
                <div key={p} className="space-y-1 sm:w-56">
                  <Label htmlFor={inputId(p)}>{p} (₱)</Label>
                  <Input
                    id={inputId(p)}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={isPending}
                    aria-invalid={bad || undefined}
                    aria-describedby={bad ? `${inputId(p)}-error` : undefined}
                    value={draft[p] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [p]: e.target.value }))}
                    placeholder="Not set"
                    className={cn(TAP_MD, 'text-right tabular-nums')}
                  />
                  {bad && <p id={`${inputId(p)}-error`} className="text-sm text-danger-fg">Enter an amount, or leave blank to clear.</p>}
                </div>
              )
            })}
          </div>

          {error && (
            <Alert variant="destructive" className="mt-3">
              <OctagonAlert aria-hidden="true" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button type="button" onClick={handleSave} disabled={isPending || readDown} className={TAP_MD}>
              {isPending ? 'Saving…' : 'Save rates'}
            </Button>
            {savedMsg && <span role="status" aria-live="polite" className="text-sm text-success-fg">{savedMsg}</span>}
          </div>
        </>
      )}
    </Panel>
  )
}
