'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { HOLD_REASON_LABELS } from '@/components/reports/McdoSendChip'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { failedText, maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import type { HoldReason } from '@/lib/mcdo-form/types'
import { confirmHeldTypes, sendWithoutTidy, saveHeldStores } from '../actions'

export type HeldRow = {
  uirId: string
  uirRef: string | null
  storeName: string | null
  detachmentName: string | null
  incidentDate: string | null
  ourColour: string | null
  ourType: string | null
  holdReasons: HoldReason[]
  /** The AI's suggested McDo type when it is a live choice of the form; else null. */
  suggestedType: string | null
  /** Only for a report held as "store not picked" on a roving post: the post's stores to pick from (see `loadRovingOptions`). */
  roving?: { options: Array<{ id: string; code: string; name: string }>; picked: string | null; stored: string | null }
}
export type TypeChoiceGroup = { colour: string; choices: string[] }

/** Matches the server cap of one confirm / save call. */
const CONFIRM_CAP = 200

const RECONCILE_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile'

export default function HeldClient({
  rows: initial, groups, isAdmin, canConfirm, canEdit,
}: { rows: HeldRow[]; groups: TypeChoiceGroup[]; isAdmin: boolean; canConfirm: boolean; canEdit: boolean }) {
  // The list follows the server rows (a revalidation can move more reports onto this page) minus the ids this view just acted on; new server
  // rows clear that set, so a saved report that is still held for another reason shows again. Choices are keyed by id, the AI suggestion is the default.
  const [seen, setSeen] = useState(initial)
  const [gone, setGone] = useState<Set<string>>(new Set())
  const rows = useMemo(() => initial.filter((r) => !gone.has(r.uirId)), [initial, gone])
  const dropRows = (ids: Iterable<string>) => setGone((g) => new Set([...g, ...ids]))
  const [choice, setChoice] = useState<Record<string, string>>({})
  const typeOf = (r: HeldRow) => choice[r.uirId] ?? r.suggestedType ?? ''
  // A tick pins the type it was made against (id -> type): a revalidation that changes the AI suggestion, or the report's eligibility, unticks it instead of sending a type nobody looked at.
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [storeChoice, setStoreChoice] = useState<Record<string, string>>({})
  const [selectedStores, setSelectedStores] = useState<Set<string>>(new Set())
  const [storesOpen, setStoresOpen] = useState(false)
  const [tidy, setTidy] = useState<{ uirId: string } | null>(null)
  const [reason, setReason] = useState('')
  const [busy, startTransition] = useTransition()

  const confirmable = (r: HeldRow) => r.holdReasons.includes('held_type')
  const isTicked = (r: HeldRow) => confirmable(r) && !!typeOf(r) && selected[r.uirId] === typeOf(r)
  // New server rows also drop every pinned tick that no longer holds (row gone, not confirmable, or type changed), so it cannot revive later or use up the cap while hidden.
  if (seen !== initial) {
    setSeen(initial)
    setGone(new Set())
    setSelected(Object.fromEntries(initial.filter(isTicked).map((r) => [r.uirId, selected[r.uirId]])))
  }
  const picked = rows.filter(isTicked)
  const toggle = (r: HeldRow) => setSelected((s) => {
    const n = { ...s }
    if (isTicked(r)) delete n[r.uirId]
    else if (Object.keys(n).length < CONFIRM_CAP) n[r.uirId] = typeOf(r)
    return n
  })

  const pickable = (r: HeldRow) => !!r.roving && r.roving.options.length > 0
  const pickedStores = useMemo(() => rows.filter((r) => selectedStores.has(r.uirId) && pickable(r) && storeChoice[r.uirId]), [rows, selectedStores, storeChoice])
  const toggleStore = (id: string) => setSelectedStores((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id)
    else if (n.size < CONFIRM_CAP) n.add(id)
    return n
  })

  const runSaveStores = () => {
    const items = pickedStores.map((r) => ({ uirId: r.uirId, expected: r.roving!.stored, storeId: storeChoice[r.uirId] }))
    startTransition(async () => {
      try {
        const res = await saveHeldStores(items)
        if ('error' in res) { toast.error(res.error); return }
        dropRows([...res.data.savedIds, ...res.data.staleIds])   // paint from the result; the action already revalidated
        setSelectedStores(new Set())
        const note = [res.data.stale > 0 ? `${res.data.stale} had already moved` : '', res.data.refused > 0 ? `${res.data.refused} could not be changed` : '', res.data.failed > 0 ? `${res.data.failed} not saved, try again` : ''].filter(Boolean).join(', ')
        toast.success(note ? `${res.data.saved} saved, ${note}.` : `${res.data.saved} saved.`)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-held:pick-stores')
        toast.error(actionFailureText(e, maybeDoneText('Saving', 'saved')))
      } finally {
        setStoresOpen(false)
      }
    })
  }

  const runConfirm = () => {
    const items = picked.map((r) => ({ uirId: r.uirId, mcdoType: typeOf(r) }))
    startTransition(async () => {
      try {
        const res = await confirmHeldTypes(items)
        if ('error' in res) { toast.error(res.error); return }
        dropRows(items.map((i) => i.uirId))   // paint from the result; the action already revalidated
        setSelected({})
        toast.success(res.data.stale > 0 ? `${res.data.confirmed} confirmed, ${res.data.stale} had already moved.` : `${res.data.confirmed} confirmed.`)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-held:confirm')
        toast.error(actionFailureText(e, maybeDoneText('Confirming', 'saved')))
      } finally {
        setConfirmOpen(false)
      }
    })
  }

  const runTidy = () => {
    if (!tidy) return
    const id = tidy.uirId
    startTransition(async () => {
      try {
        const res = await sendWithoutTidy(id, reason)
        if ('error' in res) { toast.error(res.error); return }
        dropRows([id])
        setTidy(null)
        setReason('')
        toast.success('Queued without AI tidy-up.')
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-held:no-tidy')
        toast.error(actionFailureText(e, failedText('Saving')))
      }
    })
  }

  if (rows.length === 0) return <p className="rounded-md border border-dashed border-gray-300 px-3 py-6 text-center text-sm text-gray-500">Nothing is held.</p>

  return (
    <div className="space-y-3">
      {canConfirm && (
        <div className="flex items-center gap-3">
          <Button type="button" size="sm" disabled={!canEdit || picked.length === 0 || busy} onClick={() => setConfirmOpen(true)}>
            Confirm {picked.length} type{picked.length === 1 ? '' : 's'}
          </Button>
          <span className="text-xs text-gray-500">Tick reports whose McDo type is right (up to {CONFIRM_CAP} at a time).</span>
        </div>
      )}
      {rows.some((r) => r.roving) && (
        <div className="flex items-center gap-3">
          <Button type="button" size="sm" disabled={!canEdit || pickedStores.length === 0 || busy} onClick={() => setStoresOpen(true)}>
            Save stores ({pickedStores.length})
          </Button>
          <span className="text-xs text-gray-500">Choose the store each roving report is about, tick it, then save (up to {CONFIRM_CAP} at a time).</span>
        </div>
      )}
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
            <tr>
              <th className="w-8 px-3 py-2" />
              <th className="px-3 py-2">Report</th>
              <th className="px-3 py-2">Store / post</th>
              <th className="px-3 py-2">Our type</th>
              <th className="px-3 py-2">Why held</th>
              <th className="px-3 py-2">McDo type / store</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.uirId} className="border-t border-gray-100 align-top">
                <td className="px-3 py-2">
                  {confirmable(r) && canConfirm && (
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.uirRef ?? 'report'}`}
                      checked={isTicked(r)}
                      disabled={!canEdit || !typeOf(r)}
                      onChange={() => toggle(r)}
                    />
                  )}
                  {pickable(r) && (
                    <input
                      type="checkbox"
                      aria-label={confirmable(r) && canConfirm ? `Select store of ${r.uirRef ?? 'report'}` : `Select ${r.uirRef ?? 'report'}`}
                      checked={selectedStores.has(r.uirId)}
                      disabled={!canEdit || !storeChoice[r.uirId]}
                      onChange={() => toggleStore(r.uirId)}
                    />
                  )}
                </td>
                <td className="px-3 py-2">
                  <Link className="font-medium text-blue-700 hover:underline" href={`/dashboard/reports/securityassistant/uir/${r.uirId}`}>{r.uirRef ?? 'Open'}</Link>
                  {r.incidentDate && <div className="text-xs text-gray-500"><PhtDateTime value={r.incidentDate} preset="medium" /></div>}
                </td>
                <td className="px-3 py-2">{r.storeName ?? r.detachmentName ?? '—'}</td>
                <td className="px-3 py-2">{[r.ourColour, r.ourType].filter(Boolean).join(' · ') || '—'}</td>
                <td className="px-3 py-2">
                  {r.holdReasons.map((h) => HOLD_REASON_LABELS[h]).join(', ') || '—'}
                  {isAdmin && r.holdReasons.length === 1 && r.holdReasons[0] === 'ai_failed' && (
                    <div><Button type="button" variant="link" size="sm" className="h-auto p-0" disabled={!canEdit} onClick={() => { setReason(''); setTidy({ uirId: r.uirId }) }}>Send without tidy-up…</Button></div>
                  )}
                </td>
                <td className="px-3 py-2">
                  {confirmable(r) && canConfirm ? (
                    <select
                      className="w-full max-w-xs rounded border border-gray-300 bg-white px-2 py-1 text-sm"
                      aria-label={`McDo type for ${r.uirRef ?? 'report'}`}
                      disabled={!canEdit}
                      value={typeOf(r)}
                      onChange={(e) => {
                        const v = e.target.value
                        setChoice((c) => ({ ...c, [r.uirId]: v }))
                        if (isTicked(r)) setSelected((s) => ({ ...s, [r.uirId]: v }))   // the reviewer changed the type on purpose: the tick follows
                      }}
                    >
                      <option value="" disabled>Choose a McDo type…</option>
                      {groups.map((g) => (
                        <optgroup key={g.colour} label={`Code ${g.colour}`}>
                          {g.choices.map((c) => <option key={`${g.colour}:${c}`} value={c}>{c}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  ) : '—'}
                  {pickable(r) && (
                    <select
                      className="mt-1 w-full max-w-xs rounded border border-gray-300 bg-white px-2 py-1 text-sm"
                      aria-label={`Store for ${r.uirRef ?? 'report'}`}
                      disabled={!canEdit}
                      value={storeChoice[r.uirId] ?? ''}
                      onChange={(e) => {
                        const v = e.target.value
                        setStoreChoice((c) => ({ ...c, [r.uirId]: v }))
                        if (!v) setSelectedStores((s) => { const n = new Set(s); n.delete(r.uirId); return n })
                      }}
                    >
                      <option value="" disabled>Choose a store…</option>
                      {r.roving!.options.map((o) => <option key={o.id} value={o.id}>{[o.code, o.name].filter(Boolean).join(' · ')}</option>)}
                    </select>
                  )}
                  {r.roving && r.roving.options.length === 0 && (
                    <div className="mt-1 text-xs text-gray-600">
                      No stores on this post’s list yet — ask an admin to add them on{' '}
                      {isAdmin ? <Link className="text-blue-700 underline" href={RECONCILE_HREF}>Reconcile</Link> : 'Reconcile'}.
                    </div>
                  )}
                  {confirmable(r) && r.suggestedType && <div className="mt-0.5 text-[11px] text-gray-500">AI suggestion pre-selected</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={(o) => { if (!busy) setConfirmOpen(o) }}
        title={`Confirm ${picked.length} McDo type${picked.length === 1 ? '' : 's'}?`}
        description="These reports go back in line and are sent to McDo with the types shown."
        confirmLabel="Confirm types"
        pendingLabel="Saving…"
        pending={busy}
        onConfirm={runConfirm}
      />
      <ConfirmActionDialog
        open={storesOpen}
        onOpenChange={(o) => { if (!busy) setStoresOpen(o) }}
        title={`Save ${pickedStores.length} store${pickedStores.length === 1 ? '' : 's'}?`}
        description="These reports go back in line and are sent to the McDo store shown. Reports already sent are not changed."
        confirmLabel="Save stores"
        pendingLabel="Saving…"
        pending={busy}
        onConfirm={runSaveStores}
      />
      {tidy && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o && !busy) setTidy(null) }}
          title="Send without AI tidy-up?"
          description={
            <span className="block space-y-2">
              <span className="block">The text goes to McDo exactly as written. Say why.</span>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason" aria-label="Reason" maxLength={300} />
            </span>
          }
          confirmLabel="Send without tidy-up"
          pendingLabel="Saving…"
          pending={busy}
          onConfirm={runTidy}
        />
      )}
    </div>
  )
}
