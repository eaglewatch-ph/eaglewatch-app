export const ACTION_VALUES = ['warning', 'suspension', 'defer_suspension', 'stagger_suspension', 'dismissal'] as const
export type ActionValue = typeof ACTION_VALUES[number]
const SUSPENSION_KINDS: ActionValue[] = ['suspension', 'defer_suspension', 'stagger_suspension']

export function validateActionInput(input: { actionTaken: string; suspensionDays: number | null }):
  | { ok: true } | { ok: false; error: string } {
  if (!input.actionTaken) return { ok: false, error: 'Choose an action.' }
  if (!(ACTION_VALUES as readonly string[]).includes(input.actionTaken)) return { ok: false, error: 'Invalid action.' }
  if (SUSPENSION_KINDS.includes(input.actionTaken as ActionValue)) {
    if (!input.suspensionDays || input.suspensionDays < 1) return { ok: false, error: 'Enter the number of suspension days.' }
  }
  return { ok: true }
}
