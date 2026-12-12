// lib/dar/templates.ts
//
// MVP template apply-on-load. Templates store per-(detachment, post) default
// guard/status/time, applied when no existing dar_entries row covers the
// (post, shift). Movement still wins at rank 1: if the template provides a
// guard_id and that guard has an active leave/training/etc movement, the
// status_code is swapped for the movement-derived DAR code.

import type { ExistingEntry } from './build-roster'

export type TemplateDefaults = {
  [postId: string]: {
    default_guard_id: string | null
    default_status_code: string
    default_time_in: string | null
    default_time_out: string | null
  }
}

export type ActiveMovementLite = {
  guard_id: string
  movement_type: string
}

const MOVEMENT_TO_DAR: Record<string, string> = {
  vacation_leave:    'VL',
  emergency_leave:   'EL',
  sick_leave:        'SL',
  paternity_leave:   'PL',
  maternity_leave:   'PL',
  mourning_leave:    'ML',
  training:          'TRN',
  educational_leave: 'EDL',
  awol:              'AWOL',
  awol_permanent:    'AWOL',
  suspended:         'SUSP',
  under_investigation: 'UI',
  on_duty_borrowed:  'BORROWED',
}

/**
 * Apply template defaults to a roster only where no existing entry exists.
 * Unknown post_ids in the template are ignored (post may have been deleted
 * since the snapshot was saved).
 *
 * Movement precedence: when default_guard_id is set and that guard has an
 * active movement, default_status_code is replaced by the movement-derived
 * DAR code. This preserves the rank-1 > rank-5 ordering from spec §9.1.
 */
export function applyTemplateDefaults(
  existing: ExistingEntry[],
  defaults: TemplateDefaults,
  activeMovements: ActiveMovementLite[],
  shifts: Array<'DS' | 'NS'> = ['DS', 'NS'],
): ExistingEntry[] {
  const byPostShift = new Set(existing.map((e) => `${e.post_id}-${e.shift}`))
  const movementByGuard = new Map(activeMovements.map((m) => [m.guard_id, m.movement_type]))
  const out: ExistingEntry[] = [...existing]
  for (const [postId, d] of Object.entries(defaults)) {
    for (const shift of shifts) {
      if (byPostShift.has(`${postId}-${shift}`)) continue
      let statusCode = d.default_status_code
      if (d.default_guard_id) {
        const mt = movementByGuard.get(d.default_guard_id)
        const mapped = mt ? MOVEMENT_TO_DAR[mt] : undefined
        if (mapped) statusCode = mapped
      }
      out.push({
        post_id: postId,
        shift,
        guard_id: d.default_guard_id,
        status_code: statusCode,
        time_in: d.default_time_in,
        time_out: d.default_time_out,
        draft_or_submitted: 'draft',
      })
    }
  }
  return out
}
