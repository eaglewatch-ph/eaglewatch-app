// lib/quick-file/default-type.ts
import { availableMovementTypes, type Audience } from './available-types'

// Resolve a usable default movement type from an optional prefill (e.g. a
// tracker row's current status / movement_type). The prefill is honoured only
// if it's actually filable by this audience (i.e. present in
// `availableMovementTypes(audience)`); anything unknown, non-filable, or
// admin-only-for-a-supervisor falls back to the safe default the modal also
// uses. Defaults to the admin universe so existing admin call-sites need no
// change; supervisor surfaces pass `'supervisor'` so a stray admin-only
// prefill can't seed a hidden type into the picker.
export function defaultMovementType(
  prefill: string | undefined | null,
  audience: Audience = 'admin',
): string {
  if (prefill && availableMovementTypes(audience).some((t) => t.value === prefill)) {
    return prefill
  }
  return 'on_sick_leave'
}
