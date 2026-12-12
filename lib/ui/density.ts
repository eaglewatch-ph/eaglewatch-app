// lib/ui/density.ts
// Shared table-density padding helper. The global `tableDensity` Display pref
// (lib/settings/display-prefs.ts) drives row spacing. "Compact" collapses every
// table to the queue shell's canonical `py-1` (StatusSection.tsx) so compact
// means the same thing everywhere; "comfortable" preserves the table's own
// spacing — pass the value the table used before so the default state is
// visually unchanged.
//
// Accepts either the `TableDensity` union (non-shell tables reading the pref
// directly) or a `boolean` where `true` = compact (the queue shell and the few
// tables that keep a per-session `dense` boolean toggle).

import type { TableDensity } from '@/lib/settings/display-prefs'

export function densityPadY(
  density: TableDensity | boolean,
  comfortable: string = 'py-2.5',
): string {
  const compact = density === 'compact' || density === true
  return compact ? 'py-1' : comfortable
}
