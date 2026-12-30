'use client'

// Full 201 picture for one guard, on demand. #710 already renders the urgent
// docs (expired + expiring-within-30d) as always-visible lines in this column;
// this popover adds the two things the roster still can't answer — when the
// healthy docs actually expire, and which types have NO record on file at all.
// The latter matters: ~304 of 2,002 active guards have a gap, and a clean "—"
// in this column is today indistinguishable from "nothing on file".

import Link from 'next/link'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { DOC201_DOC_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201DocKey } from '@/lib/doc201/expiry'
import { TAP_MD } from '@/lib/ui/tap-target'
import { doc201TabHref } from './TableCells'
import type { GuardRow } from './types'

type Slot =
  | { key: Doc201DocKey; label: string; state: 'expired'; expiryLabel: string; detail: string }
  | { key: Doc201DocKey; label: string; state: 'expiring'; expiryLabel: string; detail: string }
  | { key: Doc201DocKey; label: string; state: 'ok'; expiryLabel: string; detail: null }
  | { key: Doc201DocKey; label: string; state: 'missing'; expiryLabel: null; detail: null }
  | { key: Doc201DocKey; label: string; state: 'pending'; expiryLabel: string; detail: null }

type SlotsInput = Pick<GuardRow, 'doc201Expired' | 'doc201Expiring' | 'doc201Ok' | 'doc201Missing' | 'doc201Pending'>

/** Every record-backed doc type in canonical order, whatever its state.
 *  Exported — pure and non-trivial (merges differently-shaped inputs into one
 *  canonically-ordered, deduped list) — see Doc201SlotsPopover.test.ts.
 *  LESC is deliberately excluded: this popover is record-types-only. */
export function slotsFor(g: SlotsInput): Slot[] {
  const byKey = new Map<Doc201DocKey, Slot>()
  for (const d of g.doc201Expired) {
    byKey.set(d.key, { key: d.key, label: DOC201_GRID_SHORT_LABELS[d.key], state: 'expired', expiryLabel: d.expiryLabel, detail: d.overdueLabel })
  }
  for (const d of g.doc201Expiring) {
    byKey.set(d.key, { key: d.key, label: DOC201_GRID_SHORT_LABELS[d.key], state: 'expiring', expiryLabel: d.expiryLabel, detail: d.dueLabel })
  }
  for (const d of g.doc201Ok) {
    byKey.set(d.key, { key: d.key, label: DOC201_GRID_SHORT_LABELS[d.key], state: 'ok', expiryLabel: fileDateLabel(d.expiry), detail: null })
  }
  // A doc with a submitted-and-awaiting-review renewal is genuinely on file
  // (buildDoc201Slots excludes it from doc201Ok/doc201Missing precisely so it
  // lands here) — surface it as its own state rather than silently leaving a
  // gap in the 5-slot picture, which is exactly the ambiguity this popover
  // exists to remove.
  for (const key of g.doc201Pending) {
    byKey.set(key, { key, label: DOC201_GRID_SHORT_LABELS[key], state: 'pending', expiryLabel: 'renewal pending', detail: null })
  }
  for (const k of g.doc201Missing) {
    byKey.set(k, { key: k, label: DOC201_GRID_SHORT_LABELS[k], state: 'missing', expiryLabel: null, detail: null })
  }
  // Canonical order, and never render a type twice.
  return DOC201_DOC_KEYS
    .map((k) => byKey.get(k))
    .filter((s): s is Slot => !!s)
}

const SLOT_TONE = {
  expired: 'text-red-700',
  expiring: 'text-amber-700',
  ok: 'text-gray-600',
  missing: 'text-gray-400 italic',
  pending: 'text-gray-400',
} as const

export default function Doc201SlotsPopover({ g, triggerLabel }: {
  g: GuardRow
  /** Replaces "all N docs" (the roster table's "+N more"). */
  triggerLabel?: string
}) {
  const slots = slotsFor(g)
  if (slots.length === 0) return null

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`All ${DOC201_DOC_KEYS.length} 201 documents for this guard`}
          // tap-ok: ink stays tiny (text-[10px], no visible padding) — it sits
          // inline under dense table content and must not get visually
          // heavier. The tap target does NOT stay tiny: `after:` renders a
          // transparent absolutely-positioned box extending 14px past the
          // button's own edges on every side, which browsers still treat as
          // part of the button for click/tap purposes. That brings the true
          // hit area to roughly the WCAG 2.5.8 / Apple HIG ~44×44px minimum
          // without adding a single visible pixel — closes a High-severity
          // touch-target gap a reviewer flagged on the un-padded original.
          className="relative inline-flex text-[10px] text-gray-400 hover:text-gray-700 underline decoration-dotted underline-offset-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-blue-500 after:absolute after:-inset-3.5 after:content-['']"
        >
          {triggerLabel ?? `all ${DOC201_DOC_KEYS.length} docs`}
        </button>
      </PopoverTrigger>
      {/* This is a Disclosure (ARIA APG), not a Dialog. role="group" (rather
          than Radix's default role="dialog") keeps the aria-label naming the
          guard, which matters when several of these are open on a page of
          rows, without role="dialog"'s promise that focus moves into the
          panel on open.
          IMPORTANT: role alone doesn't stop that promise — Radix's
          FocusScope moves focus into the panel on every open REGARDLESS of
          role or the Popover's (default-false) `modal` prop; only
          `onOpenAutoFocus`'s preventDefault() stops it, so a panel with no
          link leaves focus on the trigger.
          The exception is a panel with expired / expiring links: it is
          portalled to the end of the body, so Tab from the trigger never
          reaches them. Focus the first one ourselves (FocusScope's own
          auto-focus skips <a> elements); Escape returns focus to the
          trigger. */}
      <PopoverContent
        role="group"
        aria-label={`201 documents for ${g.fullName}`}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          // preventScroll: the panel may not be positioned yet.
          const panel = e.currentTarget as HTMLElement
          panel.querySelector('a')?.focus({ preventScroll: true })
        }}
        align="start"
        collisionPadding={8}
        className="w-64 p-2"
      >
        <span className="block text-[10px] uppercase tracking-wide text-gray-400 px-1 pb-1">
          201 documents
        </span>
        {/* dl/dt/dd — label/value pairs, same as CardFields.tsx's
            CardField, so a screen reader hears term/definition pairs
            instead of a flat run of text. */}
        <dl className="block divide-y divide-gray-100">
          {slots.map((s) => (
            <div key={s.key} className="flex items-baseline justify-between gap-2 py-1 px-1">
              <dt className="text-[11px] text-gray-500">{s.label}</dt>
              <dd className={`text-[11px] text-right ${SLOT_TONE[s.state]}`}>
                {s.state === 'expired' || s.state === 'expiring' ? (
                  <Link
                    href={doc201TabHref(g, s.state)}
                    onClick={(e) => e.stopPropagation()}
                    title={`${s.label} — open the 201 Files tab`}
                    className={`inline-flex flex-col items-end justify-center underline underline-offset-2 ${TAP_MD}`}
                  >
                    {s.expiryLabel}
                    <span className="block text-[10px]">{s.detail}</span>
                  </Link>
                ) : (
                  s.state === 'missing' ? 'no record on file' : s.expiryLabel
                )}
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  )
}
