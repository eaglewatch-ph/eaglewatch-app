// Pure module behind the guard accessibility form and its admin "Form" tab: the field list, the built-in copy and the two parsers.
// Client-safe (no server imports). The guard page, the guard's submit action and the admin editor all go through it, so a
// bad value in the stored settings can never reach a guard (the reader neutralises it per key).

export const FORM_FIELD_KEYS = [
  'contact_number',
  'civil_status',
  'children_visit_frequency',
  'spouse_visit_frequency',
  'address_line_1',
  'address_line_2',
  'city',
  'mode_of_transportation',
  'travel_time_to_detachment',
  'travel_time_home',
] as const

export type FormFieldKey = (typeof FORM_FIELD_KEYS)[number]

/** Always asked (status forced `required`, wording editable): the roster import relies on the guard confirming them. */
export const LOCKED_FIELDS: ReadonlySet<FormFieldKey> = new Set<FormFieldKey>(['contact_number', 'civil_status'])

export const FIELD_STATUSES = ['required', 'optional', 'hidden'] as const
export type FieldStatus = (typeof FIELD_STATUSES)[number]

export type FormFieldSettings = { label: string; help: string; status: FieldStatus }

export type AccessibilityFormSettings = {
  title: string
  intro: string
  submitLabel: string
  fields: Record<FormFieldKey, FormFieldSettings>
}

export const FORM_TEXT_LIMITS = { label: 120, help: 200, title: 80, intro: 300, submitLabel: 40 } as const

const FOLLOW_UP_HELP = 'e.g. Araw-araw, Lingguhan, Buwanan'

/** Today's exact copy and rules: what a guard sees while nothing is saved (or the settings cannot be read). */
export const DEFAULT_FORM_SETTINGS: AccessibilityFormSettings = {
  title: 'Accessibility Report',
  intro: 'Confirm or update the details below so we can keep your record current.',
  submitLabel: 'Submit Accessibility Report',
  fields: {
    contact_number:           { label: 'Contact Number', help: '09xxxxxxxxx', status: 'required' },
    civil_status:             { label: 'Civil Status', help: '', status: 'required' },
    children_visit_frequency: { label: 'Gaano kadalas nakikita ang mga anak?', help: FOLLOW_UP_HELP, status: 'required' },
    spouse_visit_frequency:   { label: 'Gaano kadalas nakikita ang asawa?', help: FOLLOW_UP_HELP, status: 'required' },
    address_line_1:           { label: 'Line 1', help: 'House #, street', status: 'required' },
    address_line_2:           { label: 'Line 2', help: 'Barangay, subdivision (optional)', status: 'optional' },
    city:                     { label: 'City', help: 'Type or pick your city', status: 'required' },
    mode_of_transportation:   { label: 'Mode of Transportation', help: '', status: 'required' },
    travel_time_to_detachment: { label: 'Going to Detachment', help: '', status: 'required' },
    travel_time_home:         { label: 'Going back Home', help: '', status: 'required' },
  },
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStatus = (v: unknown): v is FieldStatus => typeof v === 'string' && (FIELD_STATUSES as readonly string[]).includes(v)

/** A stored text value: a string within the cap after trim, else undefined (the caller falls back to the default). */
function readText(v: unknown, cap: number, allowEmpty: boolean): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (t.length > cap) return undefined
  if (t === '' && !allowEmpty) return undefined
  return t
}

/**
 * The lenient READ path. Per key, a missing / wrong-typed / over-cap value falls back to that key's default (an empty label, title
 * or button too; an empty help or intro is a deliberate "show nothing"). Locked fields are always `required`. Unknown keys are
 * ignored. Never throws.
 */
export function resolveFormSettings(raw: unknown): AccessibilityFormSettings {
  const src = isRecord(raw) ? raw : {}
  const srcFields = isRecord(src.fields) ? src.fields : {}
  const fields = {} as Record<FormFieldKey, FormFieldSettings>
  for (const key of FORM_FIELD_KEYS) {
    const def = DEFAULT_FORM_SETTINGS.fields[key]
    const f = isRecord(srcFields[key]) ? (srcFields[key] as Record<string, unknown>) : {}
    fields[key] = {
      label: readText(f.label, FORM_TEXT_LIMITS.label, false) ?? def.label,
      help: readText(f.help, FORM_TEXT_LIMITS.help, true) ?? def.help,
      status: LOCKED_FIELDS.has(key) ? 'required' : isStatus(f.status) ? f.status : def.status,
    }
  }
  return {
    title: readText(src.title, FORM_TEXT_LIMITS.title, false) ?? DEFAULT_FORM_SETTINGS.title,
    intro: readText(src.intro, FORM_TEXT_LIMITS.intro, true) ?? DEFAULT_FORM_SETTINGS.intro,
    submitLabel: readText(src.submitLabel, FORM_TEXT_LIMITS.submitLabel, false) ?? DEFAULT_FORM_SETTINGS.submitLabel,
    fields,
  }
}

export type FormSettingsSaveResult = { ok: true; settings: AccessibilityFormSettings } | { ok: false; error: string }

const INVALID = 'The form settings could not be read. Please reload the page and try again.'

/**
 * The strict SAVE path. Unknown keys are stripped; a locked field sent as optional / hidden is forced to `required`; an over-cap text
 * is refused with a fixed message naming the DEFAULT label (never the input); an empty label / title / button is refused (no silent
 * default on save); an empty help or intro is allowed. A key that is missing from `raw` takes its default.
 */
export function parseFormSettingsForSave(raw: unknown): FormSettingsSaveResult {
  if (!isRecord(raw)) return { ok: false, error: INVALID }
  const fieldsRaw = raw.fields
  if (fieldsRaw !== undefined && !isRecord(fieldsRaw)) return { ok: false, error: INVALID }

  const tooLong = (name: string, cap: number) => ({ ok: false as const, error: `Text too long: ${name} (max ${cap} characters).` })
  const empty = (name: string) => ({ ok: false as const, error: `This can't be empty: ${name}.` })

  /** One text slot: undefined/missing keeps the default; anything else must be a string within the cap. */
  function text(v: unknown, def: string, cap: number, name: string, allowEmpty: boolean): { ok: true; value: string } | { ok: false; error: string } {
    if (v === undefined) return { ok: true, value: def }
    if (typeof v !== 'string') return { ok: false, error: INVALID }
    const t = v.trim()
    if (t.length > cap) return tooLong(name, cap)
    if (t === '' && !allowEmpty) return empty(name)
    return { ok: true, value: t }
  }

  const title = text(raw.title, DEFAULT_FORM_SETTINGS.title, FORM_TEXT_LIMITS.title, 'Form title', false)
  if (!title.ok) return title
  const intro = text(raw.intro, DEFAULT_FORM_SETTINGS.intro, FORM_TEXT_LIMITS.intro, 'Intro text', true)
  if (!intro.ok) return intro
  const submitLabel = text(raw.submitLabel, DEFAULT_FORM_SETTINGS.submitLabel, FORM_TEXT_LIMITS.submitLabel, 'Button text', false)
  if (!submitLabel.ok) return submitLabel

  const fields = {} as Record<FormFieldKey, FormFieldSettings>
  for (const key of FORM_FIELD_KEYS) {
    const def = DEFAULT_FORM_SETTINGS.fields[key]
    const f = (fieldsRaw as Record<string, unknown> | undefined)?.[key]
    if (f !== undefined && !isRecord(f)) return { ok: false, error: INVALID }
    const label = text(f?.label, def.label, FORM_TEXT_LIMITS.label, def.label, false)
    if (!label.ok) return label
    const help = text(f?.help, def.help, FORM_TEXT_LIMITS.help, `${def.label} (help text)`, true)
    if (!help.ok) return help
    if (f?.status !== undefined && !isStatus(f.status)) return { ok: false, error: INVALID }
    fields[key] = {
      label: label.value,
      help: help.value,
      status: LOCKED_FIELDS.has(key) ? 'required' : ((f?.status as FieldStatus | undefined) ?? def.status),
    }
  }
  return { ok: true, settings: { title: title.value, intro: intro.value, submitLabel: submitLabel.value, fields } }
}

/** True when two settings objects are identical (editor "unsaved changes" check). */
export function sameFormSettings(a: AccessibilityFormSettings, b: AccessibilityFormSettings): boolean {
  if (a.title !== b.title || a.intro !== b.intro || a.submitLabel !== b.submitLabel) return false
  return FORM_FIELD_KEYS.every((k) => {
    const x = a.fields[k]
    const y = b.fields[k]
    return x.label === y.label && x.help === y.help && x.status === y.status
  })
}
