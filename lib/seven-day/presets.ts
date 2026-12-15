// The reason presets of a 7th-day duty justification (the database CHECK lists the same six keys) and the text limits the
// database enforces (seven_day_check_reason / seven_day_check_note: 10..1000 characters after trim).

export const REASON_PRESETS = ['no_reliever', 'reliever_awol', 'client_request', 'guard_request', 'emergency', 'other'] as const
export type ReasonPreset = (typeof REASON_PRESETS)[number]

export const REASON_PRESET_LABELS: Record<ReasonPreset, string> = {
  no_reliever: 'No reliever available',
  reliever_awol: 'Reliever AWOL / absent',
  client_request: 'Client request',
  guard_request: 'Guard requested the duty',
  emergency: 'Emergency',
  other: 'Other',
}

export const REASON_TEXT_MIN = 10
export const REASON_TEXT_MAX = 1000

export function isReasonPreset(v: unknown): v is ReasonPreset {
  return typeof v === 'string' && (REASON_PRESETS as readonly string[]).includes(v)
}

/** True when the text is a valid reason / note: 10..1000 characters after trim (the database rule, checked first so a short text never costs a round trip). */
export function isValidReasonText(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const n = v.trim().length
  return n >= REASON_TEXT_MIN && n <= REASON_TEXT_MAX
}
