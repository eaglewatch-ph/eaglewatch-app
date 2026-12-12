'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import PairCard, { OTHER } from './PairCard'
import { own, type PairingActions, type PairingSuggestion } from './pairing-types'
import { usePairingActions } from './usePairingActions'

export type ToPairTabProps = {
  canEdit: boolean
  /** ONE page of the unpaired rows. */
  suggestions: PairingSuggestion[]
  /** Every exact suggestion on every page: what "Confirm all N exact matches" sends. */
  exactAllPairs: { sheetRowId: string; detachmentId: string }[]
  actions: PairingActions
  onDone?: () => void
}

// What a card remembers (choice, picked detachment, reason, open panels) is keyed by sheetRowId, never by position, so a row that leaves the page
// (paired, or paged away) never hands its state to the row that slides into its place.
const keepOnly = <T,>(m: Record<string, T>, live: Set<string>): Record<string, T> => Object.fromEntries(Object.entries(m).filter(([id]) => live.has(id)))

export default function ToPairTab({ canEdit, suggestions, exactAllPairs, actions, onDone }: ToPairTabProps) {
  const { busy, busyRow, message, messageRow, run } = usePairingActions(actions, onDone)
  const [choice, setChoice] = useState<Record<string, string>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const [otherName, setOtherName] = useState<Record<string, string>>({})
  const [reason, setReason] = useState<Record<string, string>>({})
  const [skipping, setSkipping] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState<Record<string, boolean>>({})
  // A row that leaves the list (paired) forgets what was picked for it, so it never comes back with an invisible old choice.
  const rowKey = suggestions.map((x) => x.sheetRowId).join('\n')
  const [seenKey, setSeenKey] = useState(rowKey)
  if (seenKey !== rowKey) {
    setSeenKey(rowKey)
    const live = new Set(suggestions.map((x) => x.sheetRowId))
    setChoice((m) => keepOnly(m, live))
    setOther((m) => keepOnly(m, live))
    setOtherName((m) => keepOnly(m, live))
    setSkipping((m) => keepOnly(m, live))
    setDetails((m) => keepOnly(m, live))
  }
  // A remembered choice that is no longer one of the row's options is dropped, so the radios never show one detachment and submit another. Nothing is chosen
  // for the operator unless the row has an exact name match (or no candidate at all, which opens "Another detachment…"): '' leaves every radio off and Pair disabled.
  const chosen = (s: PairingSuggestion) => {
    const c = own(choice, s.sheetRowId)
    if (c !== undefined && ((c === OTHER && canEdit) || s.candidates.some((x) => x.id === c))) return c
    if (s.candidates.length === 0) return OTHER
    // The exact-match default is only for a row the operator has not chosen on: a choice that vanished needs a fresh one.
    return c === undefined && s.confidence === 'exact' ? s.candidates[0].id : ''
  }
  // The picker mounts only while "Another detachment…" is on and starts empty, so a detachment picked for a row that is on a candidate now (the candidates
  // changed under it) is forgotten, or it would come back invisible when the row falls back to "Another detachment…".
  if (suggestions.some((x) => chosen(x) !== OTHER && own(other, x.sheetRowId))) {
    setOther((o) => Object.fromEntries(Object.entries(o).filter(([id]) => { const x = suggestions.find((y) => y.sheetRowId === id); return x !== undefined && chosen(x) === OTHER })))
  }
  const target = (s: PairingSuggestion) => (chosen(s) === OTHER ? own(other, s.sheetRowId) ?? '' : chosen(s))
  const rowIds = new Set(suggestions.map((s) => s.sheetRowId))
  // A write about a card still on screen reports under that card; any other result (the row left the list, a bulk write) stays on top.
  const topMessage = message !== null && !(messageRow !== null && rowIds.has(messageRow))

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">Each live sheet row is paired once to its app detachment, by the sheet&apos;s Row ID, so renames on either side do not break it.</p>
      {topMessage && <p role="status" className="text-sm">{message}</p>}
      {canEdit && exactAllPairs.length > 0 && (
        <Button type="button" variant="outline" className={cn(TAP_MD, 'md:min-h-9')} disabled={busy} onClick={() => run(() => actions.confirmPairs(exactAllPairs, 'bulk'))}>
          Confirm all {exactAllPairs.length} exact matches
        </Button>
      )}
      <ul className="space-y-3">
        {suggestions.map((s) => {
          const id = s.sheetRowId
          return (
            <PairCard key={id} s={s} canEdit={canEdit} busy={busy} pairing={busyRow === id}
              message={message !== null && messageRow === id ? message : null}
              chosen={chosen(s)} otherId={own(other, id) ?? ''} otherName={own(otherName, id) ?? ''} reason={own(reason, id) ?? ''}
              skipping={own(skipping, id) === true} detailsOpen={own(details, id) === true}
              onChoose={(v) => {
                // leaving "Another detachment…" unmounts the picker, which starts empty on return: forget the id it held
                setOther((o) => ({ ...o, [id]: '' }))
                setOtherName((o) => ({ ...o, [id]: '' }))
                setChoice((c) => ({ ...c, [id]: v }))
              }}
              onOther={(d) => { setOther((o) => ({ ...o, [id]: d?.id ?? '' })); setOtherName((o) => ({ ...o, [id]: d?.name ?? '' })) }}
              onReason={(v) => setReason((r) => ({ ...r, [id]: v }))}
              onToggleSkipping={() => setSkipping((m) => ({ ...m, [id]: !(own(m, id) === true) }))}
              onToggleDetails={() => setDetails((m) => ({ ...m, [id]: !(own(m, id) === true) }))}
              onPair={() => run(() => actions.confirmPairs([{ sheetRowId: id, detachmentId: target(s) }], 'manual'), undefined, id)}
              onSkip={() => run(() => actions.skipSheetRow(id, (own(reason, id) ?? '').trim()), undefined, id)} />
          )
        })}
      </ul>
    </div>
  )
}
