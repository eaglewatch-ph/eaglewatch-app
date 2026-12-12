import type React from 'react'

// Shared "aligned label/value grid" primitive for stacked mobile cards.
//
// Extracted from the supervisor manpower roster card (PR #467) where it was
// first dialled in, and previously hand-copied into the Guard Requests mobile
// card (which had silently drifted — a stray `[auto,1fr]` comma that is invalid
// CSS for grid-template-columns, plus diverging gaps/colours). Both now render
// through this one component so the two cards can never drift again.
//
// The grid is `grid-cols-[auto_1fr]`: every label auto-sizes to the widest one
// and all values line up in a single clean column, instead of each row starting
// at a different x (which is what made the cards read as "messy"). `CardField`
// is a bare <dt>/<dd> fragment so a SINGLE <dl> spans every field — wrap a run
// of <CardField>s in one <CardFields>.

/** One label/value row inside a card's aligned <dl> grid. */
export function CardField({
  label,
  children,
  valueClassName = '',
}: {
  label: string
  children: React.ReactNode
  /** Extra classes for the value cell (e.g. `tabular-nums` for dates). */
  valueClassName?: string
}) {
  return (
    <>
      <dt className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 whitespace-nowrap">
        {label}
      </dt>
      <dd className={`min-w-0 text-gray-700 ${valueClassName}`}>{children}</dd>
    </>
  )
}

/** Wraps a run of <CardField> rows in the shared two-column alignment grid. */
export function CardFields({
  children,
  className = '',
}: {
  children: React.ReactNode
  /** Extra classes on the <dl> (e.g. `text-xs` for a denser card). */
  className?: string
}) {
  return (
    <dl className={`grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 ${className}`}>
      {children}
    </dl>
  )
}
