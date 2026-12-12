'use client'
// The filing-time review step (PR 3b): rendered INLINE by the host (no nested modal — hosts include
// Radix Sheet/Dialog) in place of its form body. Owns only the per-item choices; nothing leaves this
// component until onFinish / onSkip. Skip = "kept mine" for every item (owner decision 3) — the hook
// turns it into the decisions. Reuses 3a's SuggestionCard; cards are keyed by checkId (the card seeds
// its edit draft once from `suggested`).
import { useEffect, useRef, useState } from 'react'
import SuggestionCard from './SuggestionCard'
import { AiCheckingBar } from './progress'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { ItemChoice, ReviewItem } from '@/lib/ai-grammar/filing-normalise'

const btn = cn('rounded-md border px-3 py-1.5 text-sm disabled:opacity-50', TAP_ALWAYS)
const primary = cn(btn, 'border-green-700 bg-green-700 text-white')
const shell = 'rounded-xl border border-violet-200 bg-violet-50/40 p-4 space-y-3'

export function FilingCheckingNotice({ onSkip }: { onSkip: () => void }) {
  return (
    <div role="status" aria-live="polite" data-filing-checking className={shell}>
      <p className="text-sm text-violet-900">Checking your wording…</p>
      <AiCheckingBar />
      <button type="button" onClick={onSkip} className={btn}>Skip the check</button>
    </div>
  )
}

function choiceLine(c: ItemChoice | undefined): string | null {
  if (!c) return null
  if (c.choice === 'use') return 'Using the suggestion'
  if (c.choice === 'keep') return 'Keeping your wording'
  return `Your edit: ${c.text}`
}

export default function FilingReviewStep({ items, onFinish, onSkip, onBack }: {
  items: ReviewItem[]
  onFinish: (choices: Record<string, ItemChoice>) => void
  onSkip: () => void
  onBack: () => void
}) {
  const [choices, setChoices] = useState<Record<string, ItemChoice>>({})
  // Cards whose edit box is open. Continue waits for them: finishing with an open draft would silently drop it.
  const [editing, setEditing] = useState<ReadonlySet<string>>(() => new Set())
  const setEditingFor = (checkId: string, on: boolean) => setEditing((prev) => {
    const next = new Set(prev)
    if (on) next.add(checkId); else next.delete(checkId)
    return next
  })
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const el = heading.current
    if (!el) return
    el.focus()
    // The writer pressed Submit at the bottom of a long form; bring the step into view.
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' })
  }, [])

  const set = (checkId: string, c: ItemChoice) => setChoices((prev) => ({ ...prev, [checkId]: c }))
  const decided = items.filter((i) => choices[i.checkId]).length
  const safeUndecided = items.filter((i) => i.driftFlags.length === 0 && !choices[i.checkId])
  const needLook = items.filter((i) => i.driftFlags.length > 0 && !choices[i.checkId]).length

  return (
    <section role="region" aria-label="Review your wording" data-filing-step className={shell}>
      <div className="space-y-1">
        <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-violet-900 outline-none">
          We have suggestions for {items.length === 1 ? 'one part' : `${items.length} parts`} of your report
        </h2>
        <p className="text-xs text-gray-600">Nothing changes unless you choose it. You can keep your own wording for any of them.</p>
      </div>

      {items.map((i) => {
        const line = choiceLine(choices[i.checkId])
        return (
          <SuggestionCard
            key={i.checkId}
            label={i.label}
            original={i.original}
            suggested={i.suggested}
            categories={i.categories}
            driftFlags={i.driftFlags}
            missingNumbers={i.missingNumbers}
            missingNames={i.missingNames}
            renderActions={(a) => (a.mode === 'edit' ? (
              <>
                <button
                  type="button"
                  disabled={a.draft.trim() === ''}
                  onClick={() => { set(i.checkId, { choice: 'edit', text: a.draft }); a.cancelEdit(); setEditingFor(i.checkId, false) }}
                  className={primary}
                >Use my edit</button>
                <button type="button" onClick={() => { a.cancelEdit(); setEditingFor(i.checkId, false) }} className={btn}>Cancel</button>
              </>
            ) : (
              <>
                <button type="button" aria-pressed={choices[i.checkId]?.choice === 'use'} onClick={() => set(i.checkId, { choice: 'use' })} className={primary}>Use suggestion</button>
                <button type="button" onClick={() => { a.startEdit(); setEditingFor(i.checkId, true) }} className={btn}>Edit</button>
                <button type="button" aria-pressed={choices[i.checkId]?.choice === 'keep'} onClick={() => set(i.checkId, { choice: 'keep' })} className={btn}>Keep mine</button>
                {line && <p className="basis-full text-xs text-gray-700" role="status">{line}</p>}
              </>
            ))}
          />
        )
      })}

      <div className="flex flex-wrap items-center gap-2">
        {safeUndecided.length > 0 && (
          <button
            type="button"
            onClick={() => setChoices((prev) => ({ ...prev, ...Object.fromEntries(safeUndecided.map((i) => [i.checkId, { choice: 'use' } as ItemChoice])) }))}
            className={btn}
          >Use all remaining{needLook > 0 ? ` (${needLook} need a look)` : ''}</button>
        )}
        <button type="button" disabled={decided < items.length || editing.size > 0} onClick={() => onFinish(choices)} className={primary}>Continue</button>
        <button type="button" onClick={onSkip} className={btn}>Skip — keep my wording</button>
        <button type="button" onClick={onBack} className={btn}>Back to my report</button>
      </div>
      <p className="text-xs text-gray-600">
        {decided} of {items.length} decided{editing.size > 0 ? ' — use or cancel your open edit to continue' : ''}
      </p>
    </section>
  )
}
