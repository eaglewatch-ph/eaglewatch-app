'use client'

// Looser duplicate check for the latest workbook import (issue #2387). Hand-filed responses the exact matcher could not pair (same store and day
// but a different type, or several reports that day) are compared with ALL our reports of that store and day by a fingerprint of the description
// (hashes and numbers: no report text is stored). The admin reviews counts and a spread of sample pairs, ticks "Also skip N likely duplicates"
// (default OFF) and applies exactly what was reviewed; a re-check needs fresh consent. Nothing here sends to McDo.
import { useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import type { LooseShownPair, LoosePreviewView } from '@/lib/mcdo-form/import/loose-view'
import { applyLooseDuplicates, previewLooseDuplicates } from './actions'
import LooseUndoButton from './LooseUndoButton'
import { useRunner } from './useRunner'

const UIR = '/dashboard/reports/securityassistant/uir'

function PairList({ label, pairs, total }: { label: string; pairs: LooseShownPair[]; total: number }) {
  if (total === 0) return null
  return (
    <details className="mt-1 text-xs text-gray-700">
      <summary className="cursor-pointer">{label} ({total})</summary>
      <ul className="mt-1 list-disc space-y-0.5 pl-5" aria-label={label}>
        {pairs.map((p) => (
          <li key={`${p.responseId}-${p.uirId}`}>
            McDo response {p.responseId} · report{' '}
            <Link className="font-mono text-blue-700 hover:underline" href={`${UIR}/${p.uirId}`}>{p.uirId.slice(0, 8)}</Link> · match {Math.round(p.score * 100)}%
          </li>
        ))}
        {total > pairs.length ? <li>and {total - pairs.length} more</li> : null}
      </ul>
    </details>
  )
}

export default function McdoLooseDuplicates({ importId, initial, canEdit }: { importId: string; initial: LoosePreviewView | null; canEdit: boolean }) {
  const { busy, run } = useRunner('The duplicate check', 'saved', 'mcdo-uir-stats:loose')
  const [view, setView] = useState<LoosePreviewView | null>(initial)
  const [tick, setTick] = useState(false)
  const [openApply, setOpenApply] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const v = view
  const anyBusy = busy !== null || undoing // the undo runs in its own button, which reports back so these wait for it

  async function check() {
    const res = await run('loose-preview', () => previewLooseDuplicates(importId), (d) => `Checked. ${d.wouldApply} likely duplicates found.`)
    if (res) {
      setView(res.data)
      setTick(false)
    }
  }
  async function apply() {
    if (!v?.previewId) return
    const res = await run('loose-apply', () => applyLooseDuplicates(importId, v.previewId!), (d) => `${d.applied} reports set aside as duplicates.`)
    if (res) {
      setOpenApply(false)
      setTick(false)
      setView({ ...v, applyState: res.data.failed === 0 ? 'applied' : null, applied: v.applied + res.data.applied, stale: v.stale + res.data.stale, sentSince: v.sentSince + res.data.sentSince, refused: v.refused + res.data.refused, looseLinks: v.looseLinks + res.data.applied })
    }
  }

  const applying = v?.applyState === 'applying'
  const canApply = canEdit && !!v?.previewId && v.wouldApply > 0 && v.applyState !== 'applied' && !applying

  return (
    <div className="mt-4 border-t border-gray-100 pt-3" data-slot="mcdo-loose">
      <p className="text-sm font-medium text-gray-900">Likely duplicates the exact check could not pair</p>
      <p className="mt-1 text-xs text-gray-600">
        Compares each remaining hand-filed response with all our reports of the same store and day (any status), by what the report says. Only numbers
        and fingerprints are kept, never the text. Nothing is set aside unless you tick the box below and apply.
      </p>
      <Button type="button" size="sm" variant="outline" className="mt-2" disabled={!canEdit || anyBusy || applying} onClick={() => void check()}>
        {busy === 'loose-preview' ? 'Checking…' : v?.previewId ? 'Check again' : 'Check for likely duplicates'}
      </Button>

      {v?.previewId ? (
        <div className="mt-3" aria-live="polite">
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-gray-700" aria-label="Likely duplicates result">
            <li>Would be set aside as duplicates: {v.wouldApply}</li>
            <li>Already sent to McDo, so probably entered twice (ask McDo to delete one): {v.alreadySent}</li>
            <li>Unclear sends that look like a match (resolve each by hand, never changed here): {v.uncertain}</li>
            <li>Matched to a report that is waiting, repeated or not yet approved (left alone): {v.other}</li>
            <li>Same store and day but too different to match: {v.weak}</li>
            {v.previouslyCleared > 0 ? <li>Left out because you cleared them by hand before: {v.previouslyCleared}</li> : null}
            {v.unavailable > 0 ? <li>Could not be measured (the file had no description columns): {v.unavailable}</li> : null}
            {v.rejectedNumbers + v.rejectedTime > 0 ? <li>Ruled out because numbers or times differ: {v.rejectedNumbers + v.rejectedTime}</li> : null}
          </ul>
          <PairList label="A spread of the pairs to check against McDo's file" pairs={v.sample} total={v.sample.length} />
          <PairList label="Already sent" pairs={v.alreadySentList} total={v.alreadySent} />
          <PairList label="Unclear sends" pairs={v.uncertainList} total={v.uncertain} />

          {v.applied + v.stale + v.sentSince + v.refused > 0 ? (
            <p className="mt-2 text-xs text-gray-700">
              Applied: {v.applied} set aside. Left alone because they changed: {v.stale}. Sent in the meantime: {v.sentSince}. Refused: {v.refused}.
            </p>
          ) : null}
          {applying ? <p className="mt-2 text-xs text-amber-800">An apply is running (maybe in another tab). Reload in a minute.</p> : null}

          {v.applyState !== 'applied' && v.wouldApply > 0 ? (
            <div className="mt-2">
              <label className="flex items-start gap-2 text-sm text-gray-900">
                <input type="checkbox" className="mt-1" checked={tick} disabled={!canApply || anyBusy} onChange={(e) => setTick(e.target.checked)} />
                <span>Also skip {v.wouldApply} likely duplicates (same store, same day, similar description)</span>
              </label>
              <Button type="button" size="sm" className="mt-2" disabled={!canApply || !tick || anyBusy} onClick={() => setOpenApply(true)}>
                {busy === 'loose-apply' ? 'Applying…' : 'Apply…'}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {v ? (
        <LooseUndoButton
          importId={importId} looseLinks={v.looseLinks} canEdit={canEdit} otherBusy={busy !== null} onBusyChange={setUndoing}
          onUndone={(undone) => setView({ ...v, looseLinks: Math.max(0, v.looseLinks - undone) })}
        />
      ) : null}

      <ConfirmActionDialog
        open={openApply} onOpenChange={setOpenApply} pending={anyBusy} title="Set these reports aside as duplicates?" confirmLabel="Set aside" pendingLabel="Applying…"
        description={v ? `Exactly the ${v.wouldApply} pairs you reviewed are set aside and will not be sent. Any pair that changed since the check is left alone. Nothing is sent to McDo by this step.` : ''}
        onConfirm={() => void apply()}
      />
    </div>
  )
}
