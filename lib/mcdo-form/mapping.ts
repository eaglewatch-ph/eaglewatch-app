// Our (colour, type) → McDo (colour, type) (spec §5.2, D10; plan Task 4). The McDo type string must be
// byte-exact in the LIVE TYPE question; a seed string off by whitespace is reported as `form_changed`,
// never fixed silently.
import { colourOfType, type ResolvedQuestions } from './definition'
import type { HoldReason, McdoColour } from './types'

export type MappingRow = {
  ourColour: McdoColour
  ourType: string
  /** null = no clear McDo match (held for an SA/admin pick, D10). */
  mcdoType: string | null
  /** Ongoing-equipment type: repeat chains apply (D8). */
  ongoing: boolean
  /** Send reports of this type as CASE CLOSED even inside the 30 days (an open ongoing chain still wins). */
  caseClosed: boolean
  active: boolean
}

export type ResolvedType =
  | { ok: true; mcdoColour: McdoColour; mcdoType: string; ongoing: boolean; caseClosed: boolean }
  | { ok: false; hold: Extract<HoldReason, 'no_classification' | 'held_type' | 'form_changed'> }

export function resolveMcdoType(
  input: { ourColour: McdoColour | null; ourType: string | null; overrideMcdoType: string | null },
  rows: readonly MappingRow[],
  q: ResolvedQuestions,
): ResolvedType {
  const ourType = input.ourType?.trim() ?? ''
  const row =
    input.ourColour && ourType
      ? rows.find((r) => r.ourColour === input.ourColour && r.ourType === ourType)
      : undefined

  if (input.overrideMcdoType) {
    const colour = colourOfType(q, input.overrideMcdoType)
    if (!colour) return { ok: false, hold: 'form_changed' }
    return { ok: true, mcdoColour: colour, mcdoType: input.overrideMcdoType, ongoing: row?.ongoing ?? false, caseClosed: row?.caseClosed ?? false }
  }

  if (!input.ourColour || !ourType) return { ok: false, hold: 'no_classification' }
  if (!row || !row.active || !row.mcdoType) return { ok: false, hold: 'held_type' }
  const colour = colourOfType(q, row.mcdoType)
  if (!colour) return { ok: false, hold: 'form_changed' }
  return { ok: true, mcdoColour: colour, mcdoType: row.mcdoType, ongoing: row.ongoing, caseClosed: row.caseClosed }
}

/**
 * The approve picker's case (spec 6.1): the UIR has a colour and a type but no active mapping to a McDo type. Only then may an SA's
 * McDo type be stored as an override (an override beats the admin mapping in resolveMcdoType).
 */
export function isHeldType(ourColour: McdoColour | null, ourType: string | null, rows: readonly MappingRow[]): boolean {
  const type = ourType?.trim() ?? ''
  if (!ourColour || !type) return false
  const row = rows.find((r) => r.ourColour === ourColour && r.ourType === type)
  return !row || !row.active || !row.mcdoType
}
