'use client'
import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Props<Id extends string> = {
  id: Id
  title: string
  /** Shown beside the title while collapsed, e.g. "262 pending". */
  headline?: string
  tag?: 'internal' | 'live'
  hint?: string
  open: boolean
  onToggle: (id: Id) => void
  children: ReactNode
}

export function Section<Id extends string = string>({ id, title, headline, tag, hint, open, onToggle, children }: Props<Id>) {
  const panelId = `section-${id}`
  return (
    <section id={id} className="grid grid-cols-1 gap-3 scroll-mt-14" aria-labelledby={`${panelId}-h`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={`${panelId}-h`} className="text-base font-semibold">
          <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => onToggle(id)}
            className={cn(TAP_MD, 'inline-flex items-center gap-2 rounded px-1 -mx-1 text-left hover:bg-gray-100')}>
            <span aria-hidden="true" className={cn('inline-block transition-transform', open ? 'rotate-90' : '')}>▸</span>
            {title}
            {tag && <span className="rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-gray-500">{tag === 'live' ? 'internal · live' : 'internal'}</span>}
            {!open && headline && <span className="text-sm font-medium text-gray-500">· {headline}</span>}
          </button>
        </h2>
        {open && hint && <span className="max-w-[70ch] text-[13px] text-gray-500">{hint}</span>}
      </div>
      {/* A collapsed section does not mount its charts (spec §7) — `open && children`,
          not CSS hiding, is what keeps the first render light. */}
      <div id={panelId} hidden={!open}>{open && children}</div>
    </section>
  )
}
