'use client'

// components/movements/RolePill.tsx
//
// Admin (purple) vs Supervisor (slate) label pill. Renders nothing when name
// is missing. Extracted from GuardMovementSection so shared movement
// components (Records, Tracker, Borrowed, queue configs, guard-request
// configs) can import it without pulling in the whole legacy section — that
// reverse dependency (components/movements/* importing a component defined
// inside GuardMovementSection.tsx, which itself imports from
// components/movements/*) was a circular import.

/** `large` (opt-in, default off): 12 px text for the phone card's Details, where nothing may be smaller. */
export function RolePill({ name, isAdmin, isSystem = false, large = false }: { name: string | null | undefined; isAdmin: boolean; isSystem?: boolean; large?: boolean }) {
  if (!name) return null
  // System (the non-login actor lib/system-actor.ts) outranks the admin / supervisor guess.
  const cls = isSystem
    ? 'bg-gray-200 text-gray-700 border-gray-300'
    : isAdmin
      ? 'bg-purple-100 text-purple-800 border-purple-200'
      : 'bg-slate-100 text-slate-700 border-slate-200'
  return (
    <span className={`inline-flex items-center ${large ? 'text-xs' : 'text-[9px]'} font-bold uppercase tracking-wider px-1.5 py-[1px] rounded-full border ${cls}`}>
      {isSystem ? 'System' : isAdmin ? 'Admin' : 'Supervisor'}
    </span>
  )
}
