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

/** Only this reason is followed by "Did you ask for a reliever?". */
export function asksForReliever(preset: ReasonPreset | ''): boolean {
  return preset === 'no_reliever'
}

/** The reason's name, with the reliever answer where one was given. No answer = the form did not ask, never "did not". */
export function reasonLabel(preset: ReasonPreset, asked?: boolean | null): string {
  const label = REASON_PRESET_LABELS[preset] ?? preset
  if (!asksForReliever(preset) || asked == null) return label
  return `${label} (${asked ? 'asked for one' : 'did not ask for one'})`
}

/** Label and text as one phrase; the label alone when the stored text is only the label. */
export function reasonWords(s: { reason_preset: ReasonPreset; reason_text: string; reliever_asked?: boolean | null }, sep = ' — '): string {
  const label = reasonLabel(s.reason_preset, s.reliever_asked)
  return s.reason_text.trim() === (REASON_PRESET_LABELS[s.reason_preset] ?? s.reason_preset) ? label : `${label}${sep}${s.reason_text}`
}
