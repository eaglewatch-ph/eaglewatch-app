'use client'
// One AI grammar suggestion: word diff (default), plain before/after, or an
// edit box. The card owns only its view mode and edit draft; the host decides
// which actions exist (reviewer: Approve / Edit / Reject — filing step in 3b:
// Use / Edit / Keep mine) through `renderActions`.
import { useState, type ReactNode } from 'react'
import { Textarea } from '@/components/ui/textarea'
import { lfNewlines } from '@/lib/ai-grammar/newlines'
import { wordDiff } from '@/lib/ai-grammar/word-diff'
import { CATEGORY_LABELS, type Category } from '@/lib/ai-grammar/categories'
import type { DriftFlag } from '@/lib/ai-grammar/fact-drift'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** A whitespace-only added/removed diff segment is invisible under a tint alone
 *  (a space) or not shown at all (a line break) — mark it, keeping the raw
 *  whitespace in the DOM after the marker so the displayed text still rebuilds. */
function whitespaceNote(text: string): { marker: string; words: string } | null {
  if (text === '' || /\S/.test(text)) return null
  const marker = Array.from(text, (c) => (c === '\n' ? '↵' : c === '\t' ? '→' : '·')).join('')
  const kinds = [
    /\n/.test(text) ? (text.match(/\n/g)!.length > 1 ? 'line breaks' : 'line break') : null,
    /\t/.test(text) ? 'tab' : null,
    / |[^\S\n\t]/.test(text) ? 'space' : null,
  ].filter(Boolean)
  return { marker, words: kinds.join(' and ') }
}

function Marked({ text }: { text: string }) {
  const note = whitespaceNote(text)
  if (!note) return <>{text}</>
  return (
    <>
      <span aria-hidden="true" className="text-gray-500">{note.marker}</span>
      <span className="sr-only">{note.words}</span>
      {text}
    </>
  )
}

export type SuggestionCardActions = {
  mode: 'diff' | 'plain' | 'edit'
  /** The edit box's current text (starts as the suggestion). */
  draft: string
  startEdit: () => void
  cancelEdit: () => void
}

export type SuggestionCardProps = {
  label: string
  original: string
  suggested: string
  categories: Category[]
  driftFlags: DriftFlag[]
  missingNumbers: string[]
  missingNames: string[]
  writerKept?: boolean
  /** Single-column plain before / after (the queue sheet is too narrow for the `md:` two-column grid). */
  compact?: boolean
  renderActions: (a: SuggestionCardActions) => ReactNode
}

export default function SuggestionCard({
  label, original, suggested, categories, driftFlags, missingNumbers, missingNames, writerKept = false, compact = false, renderActions,
}: SuggestionCardProps) {
  const [mode, setMode] = useState<'diff' | 'plain' | 'edit'>('diff')
  const [draft, setDraft] = useState(suggested)

  // Display and diff in LF. A saved multi-line narrative is CRLF (multipart save) and a
  // suggestion stored before #1361 can be LF: diffing mixed forms paints a phantom "space"
  // change on every line. The EDIT draft is untouched (3b compares it to persisted text itself).
  const shownOriginal = lfNewlines(original)
  const shownSuggested = lfNewlines(suggested)

  const actions: SuggestionCardActions = {
    mode,
    draft,
    startEdit: () => { setDraft(suggested); setMode('edit') },
    cancelEdit: () => { setDraft(suggested); setMode('diff') },
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</p>
          {categories.map((c) => (
            <span key={c} className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] text-violet-800">{CATEGORY_LABELS[c]}</span>
          ))}
          {writerKept && (
            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-700">The writer kept their wording</span>
          )}
        </div>
        {mode !== 'edit' && (
          <button
            type="button"
            className={cn('text-xs text-gray-500 underline', TAP_ALWAYS)}
            onClick={() => setMode(mode === 'diff' ? 'plain' : 'diff')}
          >
            {mode === 'diff' ? 'Show plain before / after' : 'Show changes'}
          </button>
        )}
      </div>

      {mode === 'diff' && (
        <p className="whitespace-pre-wrap text-sm leading-relaxed">
          {wordDiff(shownOriginal, shownSuggested).map((s, i) =>
            s.kind === 'same' ? <span key={i}>{s.text}</span>
              : s.kind === 'removed' ? <del key={i} className="bg-red-50 text-red-700 line-through"><Marked text={s.text} /></del>
              : <ins key={i} className="bg-green-50 text-green-800 no-underline"><Marked text={s.text} /></ins>)}
        </p>
      )}
      {mode === 'plain' && (
        <div className={compact ? 'grid gap-3' : 'grid gap-3 md:grid-cols-2'}>
          <div className="min-w-0"><p className="text-xs text-gray-500">Before</p><p className="whitespace-pre-wrap text-sm">{shownOriginal}</p></div>
          <div className="min-w-0"><p className="text-xs text-gray-500">After</p><p className="whitespace-pre-wrap text-sm">{shownSuggested}</p></div>
        </div>
      )}
      {mode === 'edit' && (
        <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={4} aria-label={`Edit ${label}`} />
      )}

      {driftFlags.length > 0 && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Check this one:
          {missingNumbers.length > 0 && <> a number in the original is missing from the suggestion ({missingNumbers.join(', ')}).</>}
          {missingNames.length > 0 && <> a name may be missing ({missingNames.join(', ')}).</>}
          {driftFlags.includes('length_shift') && <> the length changed a lot.</>}
        </p>
      )}

      <div className="flex flex-wrap gap-2">{renderActions(actions)}</div>
    </div>
  )
}
