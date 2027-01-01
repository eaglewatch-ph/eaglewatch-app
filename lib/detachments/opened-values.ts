// The detachment edit form posts what it opened with beside what it shows, so a save writes only what its editor changed and
// leaves another editor's newer value in an untouched field alone. The server runs both through one parser and compares per
// column. Client-safe. The requirement columns, status/dates and the McDo store type keep their own baselines.
import { cmToFeetInches } from '@/lib/screening/height'
import { normalizeOptionLabel } from '@/lib/option-lists/registry'

/** The hidden field holding the values an edit form opened with (JSON). */
export const OPENED_VALUES_FIELD = 'detachment_opened'

/** Form field name → the string its control posts. An unticked box is ''; radios with nothing chosen have no key. */
export type FormValues = Record<string, string>

const FIELDS = [
  'detachment_id', 'name', 'city', 'area', 'client_id', 'batch_id', 'reliever_ratio', 'ddo_shift_hours', 'address_1',
  'address_2', 'contact_number', 'email', 'shift_cutoff_time', 'map_embed_url', 'primary_contact', 'client_email_recipients',
  'remarks', 'timekeeping_mode', 'md_bdo_pattern', 'dar_submit_deadline_minutes', 'dtr_filing_start_date',
  'dtr_filing_start_confirmed', 'dmc_signatory_name', 'dmc_signatory_title', 'dmc_signatory_email', 'dmc_signatory_phone',
  'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'parent_detachment_id', 'is_main_office',
  'screen_min_age', 'screen_max_age', 'screen_min_height_ft', 'screen_min_height_in', 'screen_min_education', 'photo_url',
] as const
const RADIOS: readonly string[] = ['timekeeping_mode']

/** The columns of a parsed form that are compared, and so written only when changed. */
const COLUMNS = [
  'detachment_id', 'name', 'city', 'area', 'client_id', 'batch_id', 'reliever_ratio', 'ddo_shift_hours', 'address_1',
  'address_2', 'contact_number', 'email', 'shift_cutoff_time', 'map_embed_url', 'primary_contact', 'client_email_recipients',
  'remarks', 'timekeeping_mode', 'md_bdo_pattern', 'dar_submit_deadline_minutes', 'dtr_filing_start_date',
  'dtr_filing_start_source', 'dmc_signatory_name', 'dmc_signatory_title', 'dmc_signatory_email', 'dmc_signatory_phone',
  'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'parent_detachment_id', 'is_main_office',
] as const
// The tick confirms the date on screen: the two are written together.
const FILING_START: readonly string[] = ['dtr_filing_start_date', 'dtr_filing_start_source']

/** The fields behind a column, where they are not named after it. */
const FIELDS_OF: Record<string, readonly string[]> = {
  dtr_filing_start_source: ['dtr_filing_start_confirmed'],
  min_age: ['screen_min_age'],
  max_age: ['screen_max_age'],
  min_height_cm: ['screen_min_height_ft', 'screen_min_height_in'],
  min_education: ['screen_min_education'],
}

const RATIOS = ['4:1', '5:1', '6:1']
const TIMEKEEPING = ['phone_soundoff', 'biometrics']
const FEET = ['4', '5', '6', '7']

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v))
/** A select shows `fallback` for a stored value it has no option for, and posts that. */
const option = (v: unknown, options: readonly string[], fallback: string): string => (options.includes(text(v)) ? text(v) : fallback)
const override = (v: unknown, yes: string, no: string): string => (v === true ? yes : v === false ? no : 'inherit')

/** A stored detachment (and its screening row) as the edit form's controls would post it untouched. */
export function openedFormValues(row: Record<string, unknown>, screening: object | null): FormValues {
  const s = (screening ?? {}) as Record<string, unknown>
  const height = cmToFeetInches(s.min_height_cm == null ? null : Number(s.min_height_cm))
  const timekeeping = text(row.timekeeping_mode ?? 'phone_soundoff')
  return {
    detachment_id: text(row.detachment_id),
    name: text(row.name),
    city: text(row.city),
    area: text(row.area ?? 'NCR'),
    client_id: text(row.client_id),
    batch_id: text(row.batch_id),
    reliever_ratio: option(row.reliever_ratio ?? '5:1', RATIOS, '4:1'),
    ddo_shift_hours: text(row.ddo_shift_hours ?? 12),
    address_1: text(row.address_1),
    address_2: text(row.address_2),
    contact_number: text(row.contact_number),
    email: text(row.email),
    shift_cutoff_time: text(row.shift_cutoff_time),
    map_embed_url: text(row.map_embed_url),
    primary_contact: text(row.primary_contact),
    client_email_recipients: ((row.client_email_recipients as string[] | null | undefined) ?? []).join(', '),
    remarks: text(row.remarks),
    ...(TIMEKEEPING.includes(timekeeping) ? { timekeeping_mode: timekeeping } : {}),
    md_bdo_pattern: option(row.md_bdo_pattern, RATIOS, ''),
    dar_submit_deadline_minutes: text(row.dar_submit_deadline_minutes ?? 120),
    dtr_filing_start_date: text(row.dtr_filing_start_date),
    dtr_filing_start_confirmed: row.dtr_filing_start_source === 'confirmed' ? 'on' : '',
    dmc_signatory_name: text(row.dmc_signatory_name),
    dmc_signatory_title: text(row.dmc_signatory_title),
    dmc_signatory_email: text(row.dmc_signatory_email),
    dmc_signatory_phone: text(row.dmc_signatory_phone),
    ddo_email_paused: override(row.ddo_email_paused, 'pause', 'send'),
    ddo_auto_email_enabled: override(row.ddo_auto_email_enabled, 'on', 'off'),
    ddo_email_day: text(row.ddo_email_day),
    parent_detachment_id: text(row.parent_detachment_id),
    is_main_office: row.is_main_office === true ? 'on' : '',
    screen_min_age: text(s.min_age),
    screen_max_age: text(s.max_age),
    screen_min_height_ft: height ? option(height.feet, FEET, '') : '',
    screen_min_height_in: height ? String(height.inches) : '',
    screen_min_education: text(s.min_education),
    // The uploader opens empty and keeps a finished URL after the save: compared like a field, one upload is written once.
    photo_url: '',
  }
}

/** What a submitted edit form carries, in the same shape. */
export function submittedFormValues(fd: FormData): FormValues {
  const out: FormValues = {}
  for (const field of FIELDS) {
    const v = fd.get(field)
    if (typeof v === 'string') out[field] = v
    else if (!RADIOS.includes(field)) out[field] = ''
  }
  return out
}

/** The values the edit form opened with, as a post the form parsers can read; null when the post carries none (a page loaded
 *  before this field existed). */
export function readOpenedFormValues(fd: FormData): FormData | null {
  let raw: unknown
  try {
    raw = JSON.parse(String(fd.get(OPENED_VALUES_FIELD) ?? ''))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const values = raw as Record<string, unknown>
  const out = new FormData()
  for (const field of FIELDS) {
    const v = values[field]
    if (typeof v === 'string') out.set(field, v)
    else if (!RADIOS.includes(field)) return null
  }
  return out
}

/** The opened-with values after a save committed `columns`: those fields now hold what was sent, the rest stay as opened. */
export function movedFormValues(opened: FormValues, sent: FormValues, columns: readonly string[]): FormValues {
  const next = { ...opened }
  for (const field of columns.flatMap((c) => FIELDS_OF[c] ?? [c])) {
    if (field in sent) next[field] = sent[field]
  }
  return next
}

/** A parsed value as the control would send it back untouched: line endings, stored seconds and city spelling do not count. */
function comparable(column: string, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((s) => String(s).replace(/[\r\n]/g, '')).join(',')
  if (typeof v !== 'string') return v ?? null
  if (column === 'remarks') return v.replace(/\r\n?/g, '\n').trim()
  const line = v.replace(/[\r\n]/g, '').trim()
  if (column === 'shift_cutoff_time') return line.replace(/^(\d\d:\d\d):00(\.0+)?$/, '$1')
  if (column === 'city') return normalizeOptionLabel(line).toLowerCase()
  return line
}

/** The columns on which the parsed post differs from the parsed opened-with values. */
export function changedColumns(opened: object, posted: object): string[] {
  const before = opened as Record<string, unknown>
  const after = posted as Record<string, unknown>
  const changed = COLUMNS.filter((c) => comparable(c, before[c]) !== comparable(c, after[c])) as string[]
  if (!changed.some((c) => FILING_START.includes(c))) return changed
  return [...new Set([...changed, ...FILING_START])]
}
