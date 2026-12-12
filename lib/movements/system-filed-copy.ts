// lib/movements/system-filed-copy.ts
//
// [X1] The wording of the "who filed this" badge (components/movements/SystemFiledBadge.tsx). Kept in a PLAIN module,
// not in the 'use client' badge file: the profile's Movement History tab is a Server Component and asks which rows get
// a badge, and a function exported from a 'use client' file reaches the server only as a client reference, so calling
// it there throws at render. Pure and client-safe: constants and one function, keyed on lib/movements/system-filed.ts.

import {
  isSystemFiledAo,
  isSystemFiledImportReturn,
  systemFiledSource,
  type SystemFiledRow,
} from '@/lib/movements/system-filed'

const NO_ORDER = 'No assignment order exists for it, so there is nothing to print.'
const IMPORT_RETURN_TEXT = 'Filed automatically by the roster import; correct the roster sheet instead of editing it.'
const IMPORT_OTHER_TEXT = 'Filed automatically by the roster import from the roster sheet.'

const RESIGNATION_SWEEP_TEXT =
  "Filed automatically because the last working day on the guard's resignation letter passed with no Resignation movement. Discipline or Deployment checks it and acknowledges it, or cancels it if the guard is staying; nothing changes until then."

export type SystemFiledBadgeText = { label: string; text: string; note?: string }

/** The badge's wording for a row, or null when the system filed it under neither writer's name. */
export function systemFiledBadgeCopy(row: SystemFiledRow): SystemFiledBadgeText | null {
  const source = systemFiledSource(row)
  if (source === 'roster_import') {
    const isReturn = isSystemFiledImportReturn(row)
    return {
      label: 'Roster import',
      text: isReturn ? IMPORT_RETURN_TEXT : IMPORT_OTHER_TEXT,
      note: isReturn ? `This is the guard's return to duty. ${NO_ORDER}` : undefined,
    }
  }
  if (source === 'leave_sweep') {
    return {
      label: 'Auto-closed leave',
      text: 'Filed automatically when a leave stayed open past its return date. It closes the leave; nobody issued an order.',
      note: isSystemFiledAo(row) ? NO_ORDER : undefined,
    }
  }
  if (source === 'resignation_sweep') {
    return { label: 'From the resignation letter', text: RESIGNATION_SWEEP_TEXT }
  }
  return null
}
