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

/** Characters after trim, counted as the database's char_length does: code points, not UTF-16 units. */
export function reasonTextLength(s: string): number {
  return [...s.trim()].length
}

/** True when the text is a valid reason / note: 10..1000 characters after trim (the database rule, checked first so a short text never costs a round trip). */
export function isValidReasonText(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const n = reasonTextLength(v)
  return n >= REASON_TEXT_MIN && n <= REASON_TEXT_MAX
}

/** A picked reason is enough on its own, except where the label says nothing about what happened. */
export function needsTypedReason(preset: ReasonPreset): boolean {
  return preset === 'emergency' || preset === 'other'
}

/** What is stored for a picked reason: the typed text when it is valid, else (nothing typed, none needed) the label itself. Null = refuse. */
export function reasonTextToStore(preset: ReasonPreset, text: string): string | null {
  if (typeof text !== 'string') return null
  const typed = text.trim()
  if (!typed) return needsTypedReason(preset) ? null : REASON_PRESET_LABELS[preset]
  return isValidReasonText(typed) ? typed : null
}

/** Label and text as one phrase; the label alone when the stored text is only the label. */
export function reasonWords(preset: ReasonPreset, text: string, sep = ' — '): string {
  const label = REASON_PRESET_LABELS[preset] ?? preset
  return text.trim() === label ? label : `${label}${sep}${text}`
}
