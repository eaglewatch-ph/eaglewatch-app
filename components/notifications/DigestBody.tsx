'use client'
// components/notifications/DigestBody.tsx
// Structured in-app rendering of a document-expiry digest. The inbox otherwise
// clamps the notification body to 2 lines (ExpandableBody) — fine for a one-line
// alert, useless for a grouped digest. This parses the digest body and renders
// detachment sub-headers + per-document rows with a timing chip, collapsed to a
// handful of rows with a "Show all N documents" toggle.

import { useState } from 'react'
import { parseDigestBody, countDigestDocs, type DigestItem } from '@/lib/notifications/parse-digest'

const COLLAPSE_DOCS = 6

/** Chip colour by timing: expired = rose, ≤7 days = amber, else neutral. */
function timingClasses(item: Extract<DigestItem, { kind: 'doc' }>): string {
  if (item.expired) return 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
  const days = item.timing.match(/(\d+)\s*day/)
  if (days && Number(days[1]) <= 7) return 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
  return 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'
}

/** Slice items so the collapsed view shows the first `COLLAPSE_DOCS` documents
 *  (plus any headers that precede them), ending on a document — never a dangling
 *  header. */
function collapsedSlice(items: DigestItem[]): DigestItem[] {
  const out: DigestItem[] = []
  let docs = 0
  for (const item of items) {
    if (item.kind === 'doc') {
      if (docs >= COLLAPSE_DOCS) break
      docs++
    }
    if (item.kind === 'more') break  // the tail belongs to the expanded view
    out.push(item)
  }
  return out
}

/**
 * `skipLicences`: the caller renders the 201 backlog digest's "Licences: N expired" line itself (the supervisor inbox, as a link that sits
 * OUTSIDE the row's own link — a prop here could not escape it). Without it the line is plain text, as in the admin inbox. Either way it is
 * never inside the collapsible slice: a collapsed digest of many guard rows must still show it.
 */
export function DigestBody({ body, className, noun = 'documents', skipLicences = false }: { body: string; className?: string; noun?: string; skipLicences?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const items = parseDigestBody(body)
  const totalDocs = countDigestDocs(items)
  const canCollapse = totalDocs > COLLAPSE_DOCS
  const licenceItems = items.filter((i) => i.kind === 'licences')
  const shown = expanded || !canCollapse
    ? items
    : [...collapsedSlice(items.filter((i) => i.kind !== 'licences')), ...licenceItems]
  const visible = skipLicences ? shown.filter((i) => i.kind !== 'licences') : shown

  return (
    <div className={['mt-1', className].filter(Boolean).join(' ')}>
      <div className="space-y-0.5">
        {visible.map((item, i) => {
          if (item.kind === 'header') {
            return (
              <div
                key={i}
                className="text-[10.5px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400 mt-2 first:mt-0"
              >
                {item.site}
              </div>
            )
          }
          if (item.kind === 'more') {
            return (
              <div key={i} className="text-[11px] italic text-zinc-400 dark:text-zinc-500 mt-1.5">
                {item.text}
              </div>
            )
          }
          if (item.kind === 'licences') {
            return (
              <div key={i} className="text-[11.5px] font-medium mt-1.5 text-zinc-700 dark:text-zinc-200">
                {item.text}
              </div>
            )
          }
          if (item.kind === 'trend') {
            // A rising backlog is the bad direction here (more expired
            // documents), so `up` is rose and `down` emerald — the inverse of
            // a revenue chart, matching every other 201 surface.
            const tone = item.direction === 'up'
              ? 'text-rose-700 dark:text-rose-300'
              : item.direction === 'down'
                ? 'text-emerald-700 dark:text-emerald-300'
                : 'text-zinc-500 dark:text-zinc-400'
            return (
              <div key={i} className={`text-[11.5px] font-medium mb-1.5 ${tone}`}>
                {item.text}
              </div>
            )
          }
          return (
            <div key={i} className="flex items-center gap-2 leading-snug">
              <span className="text-[12px] font-medium text-zinc-700 dark:text-zinc-200 truncate">{item.name}</span>
              {item.doc && <span className="text-[11.5px] text-zinc-500 dark:text-zinc-400 truncate">{item.doc}</span>}
              {item.timing && (
                <span className={['ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold', timingClasses(item)].join(' ')}>
                  {item.timing}
                </span>
              )}
            </div>
          )
        })}
      </div>

      {canCollapse && (
        <button
          type="button"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); setExpanded((p) => !p) }}
          className="inline-flex items-center min-h-9 py-1 text-[11px] font-semibold text-blue-600 hover:underline mt-1"
        >
          {expanded ? 'Show less' : `Show all ${totalDocs} ${noun}`}
        </button>
      )}
    </div>
  )
}
