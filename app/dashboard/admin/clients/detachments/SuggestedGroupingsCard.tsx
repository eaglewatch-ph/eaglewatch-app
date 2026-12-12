'use client'

// "Suggested main / sub groupings" on the Detachments list: base + ADHOC / augmentation twins the name matcher found
// (lib/detachments/parent-matcher.ts). Link reuses linkSubDetachment (same gates + audit as the Sub-detachments panel);
// "Not a pair" records a dismissal (a rename re-surfaces it) and Undo takes one back. Mounted only for admins who can
// edit Clients (DetachmentsContent). None of the three actions revalidatePath: a success is ONE safe refresh here,
// a rejection (deploy invalidated the action, network drop) also refreshes once because the write may have landed.
// Busy state is per row (plain state, not one transition around write + refresh), so the buttons re-enable the moment
// the action returns, not when the repaint lands.

import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import type { SuggestedPair } from '@/lib/detachments/parent-matcher'
import type { DismissedPair } from '@/lib/detachments/grouping-suggestions'
import { linkSubDetachment } from './[id]/sub-detachment-actions'
import { dismissGroupingPair, undismissGroupingPair } from './grouping-actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  pairs: SuggestedPair[]
  dismissed: DismissedPair[]
}

type Outcome = { ok: true; alreadyDismissed?: true; alreadyUndone?: true } | { ok: false; error: string }

const LINK_CLASS = cn('inline-flex items-center text-sm font-medium text-blue-700 hover:underline', TAP_MD)
const href = (id: string) => `/dashboard/admin/clients/detachments/${id}`
const rowKey = (p: { mainId: string; subId: string }) => `${p.mainId}|${p.subId}`

function PairText({ p }: { p: SuggestedPair }) {
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 min-w-0 text-sm text-zinc-700">
      <Link href={href(p.subId)} className={LINK_CLASS}>{p.subName}</Link>
      <span aria-hidden="true">→</span>
      <span>sub-detachment of</span>
      <Link href={href(p.mainId)} className={LINK_CLASS}>{p.mainName}</Link>
    </span>
  )
}

export default function SuggestedGroupingsCard({ pairs, dismissed }: Props) {
  const safeRefresh = useSafeRefresh()
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [formKey, setFormKey] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [status, setStatus] = useState('')

  if (pairs.length === 0 && dismissed.length === 0) return null

  function openForm(key: string) { setFormKey(key); setNote(''); setStatus('') }
  function closeForm() { setFormKey(null); setNote('') }

  async function run(key: string, call: () => Promise<Outcome>, okMessage: string, rejected: { verb: string; done: string; area: string }) {
    if (busyKey) return
    setBusyKey(key)
    setStatus('')
    try {
      const r = await call()
      // The server answered. The grouping actions revalidate nothing: ok repaints below (after a result); a returned error owes the refresh
      // of an earlier rejected call (it may have landed).
      const refreshOwed = noteServerReached()
      if (r.ok) {
        closeForm()
        const message =
          'alreadyDismissed' in r && r.alreadyDismissed ? 'Already marked by another admin.'
            : 'alreadyUndone' in r && r.alreadyUndone ? 'Already moved back by another admin.'
              : okMessage
        setStatus(message)
        // The refresh below unmounts this card when it was the last suggestion, taking the inline status with it, so the
        // outcome is also toasted (the toaster lives above the page and survives the unmount).
        toast.success(message)
        void safeRefresh()
      } else {
        setStatus(r.error)
        if (refreshOwed) void safeRefresh()
      }
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      // Rule S: a fixed sentence, never the caught text. The call rejected, so the write may have landed and the
      // action never reached its repaint: one refresh (through the reachability probe) shows the truth. Awaited so `busyKey` (the only lock on
      // the buttons) holds until it settles; the note form is closed above, so nothing typed is at risk.
      addBreadcrumbLazy('action.rejected', rejected.area)
      const message = actionFailureText(e, maybeDoneText(rejected.verb, rejected.done))
      setStatus(message)
      toast.error(message)
      closeForm()
      if (!isSignedOutRejection(e)) await safeRefresh()
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section className="rounded-lg border border-amber-200 bg-amber-50/60 p-4 space-y-3" aria-labelledby="suggested-groupings-title">
      <header>
        <h2 id="suggested-groupings-title" className="font-semibold text-zinc-900">Suggested main / sub groupings</h2>
        <p className="text-sm text-zinc-600">
          These look like a base detachment and its ADHOC / augmentation crew. Link them to staff and count them as one pool.
        </p>
      </header>

      <p role="status" aria-live="polite" className={cn('text-sm text-zinc-700', !status && 'sr-only')}>{status}</p>

      {pairs.length > 0 && (
        <ul className="divide-y divide-amber-100 rounded-md border border-amber-100 bg-white">
          {pairs.map((p) => {
            const key = rowKey(p)
            const busy = busyKey === key
            const open = formKey === key
            return (
              <li key={key} className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
                <PairText p={p} />
                <div className="flex flex-col items-start gap-2 sm:items-end">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button" size="sm" className={TAP_MD}
                      aria-label={`Link ${p.subName} under ${p.mainName}`}
                      disabled={busyKey !== null}
                      onClick={() => run(
                        key,
                        () => linkSubDetachment(p.mainId, p.subId),
                        `Linked ${p.subName} under ${p.mainName}.`,
                        { verb: 'Link', done: 'linked', area: 'groupings:link' },
                      )}
                    >
                      {busy && !open ? 'Linking…' : 'Link'}
                    </Button>
                    {!open && (
                      <Button
                        type="button" size="sm" variant="outline" className={TAP_MD}
                        aria-label={`Not a pair: ${p.subName} and ${p.mainName}`}
                        disabled={busyKey !== null}
                        onClick={() => openForm(key)}
                      >
                        Not a pair
                      </Button>
                    )}
                  </div>
                  {open && (
                    <div className="flex w-full max-w-sm flex-col items-end gap-2">
                      <textarea
                        autoFocus
                        aria-label="Note (optional)"
                        placeholder="Note (optional)"
                        maxLength={500}
                        rows={2}
                        value={note}
                        disabled={busy}
                        onChange={(e) => setNote(e.target.value)}
                        className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm')}
                      />
                      <div className="flex gap-2">
                        <Button
                          type="button" size="sm" className={TAP_MD} disabled={busyKey !== null}
                          onClick={() => run(
                            key,
                            () => dismissGroupingPair({ mainId: p.mainId, subId: p.subId, expectedNames: [p.mainName, p.subName], note: note.trim() || null }),
                            'Marked "Not a pair".',
                            { verb: 'Save', done: 'saved', area: 'groupings:dismiss' },
                          )}
                        >
                          {busy ? 'Saving…' : 'Save'}
                        </Button>
                        <Button type="button" size="sm" variant="ghost" className={TAP_MD} disabled={busy} onClick={closeForm}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {dismissed.length > 0 && (
        <details>
          <summary className={cn('cursor-pointer text-sm font-medium text-zinc-700', TAP_MD)}>
            Dismissed ({dismissed.length})
          </summary>
          <ul className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200 bg-white">
            {dismissed.map((d) => {
              const key = rowKey(d)
              return (
                <li key={key} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                  <div className="space-y-0.5 min-w-0">
                    <PairText p={d} />
                    {d.note && <p className="text-sm text-gray-500">{d.note}</p>}
                  </div>
                  <Button
                    type="button" size="sm" variant="outline" className={TAP_MD}
                    aria-label={`Undo: ${d.subName} and ${d.mainName}`}
                    disabled={busyKey !== null}
                    onClick={() => run(
                      key,
                      () => undismissGroupingPair({ mainId: d.mainId, subId: d.subId, expectedDismissedAt: d.dismissedAt }),
                      'Moved back to the suggestions.',
                      { verb: 'Undo', done: 'undone', area: 'groupings:undismiss' },
                    )}
                  >
                    {busyKey === key ? 'Undoing…' : 'Undo'}
                  </Button>
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </section>
  )
}
