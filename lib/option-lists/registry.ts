// The managed option lists — keys MUST match the CHECK on
// public.option_list_values.list_key (20261006160000_option_lists.sql).
// Gate semantics: ADD needs section edit on ANY listed section (adding a value
// changes no record); RENAME/DELETE need it on ALL (a rename rewrites records in
// every one of those sections).
export const OPTION_LIST_KEYS = ['city', 'offense', 'uniform_item', 'uniform_type', 'religion'] as const
export type OptionListKey = (typeof OPTION_LIST_KEYS)[number]

export const OPTION_LABEL_MAX = 300

type ListConfig = {
  noun: string
  nounPlural: string
  /** Shown in confirms: "12 records (detachments, employees, …) will change". */
  usageLabel: string
  addSections: readonly string[]
  manageSections: readonly string[]
}

export const OPTION_LISTS: Record<OptionListKey, ListConfig> = {
  city: {
    noun: 'city', nounPlural: 'cities',
    usageLabel: 'detachments, employees, accessibility reports and sound-offs',
    addSections: ['clients', 'human-resources', 'deployment'],
    manageSections: ['clients', 'human-resources', 'deployment'],
  },
  offense: {
    noun: 'offense', nounPlural: 'offenses', usageLabel: 'offense and warning records',
    addSections: ['human-resources'], manageSections: ['human-resources'],
  },
  uniform_item: {
    noun: 'uniform item', nounPlural: 'uniform items', usageLabel: 'uniform releases',
    addSections: ['human-resources'], manageSections: ['human-resources'],
  },
  uniform_type: {
    noun: 'uniform type', nounPlural: 'uniform types', usageLabel: 'detachments and client requirements',
    addSections: ['clients'], manageSections: ['clients'],
  },
  religion: {
    noun: 'religion', nounPlural: 'religions', usageLabel: 'employees',
    addSections: ['human-resources'], manageSections: ['human-resources'],
  },
}

export function isOptionListKey(v: unknown): v is OptionListKey {
  return typeof v === 'string' && (OPTION_LIST_KEYS as readonly string[]).includes(v)
}

// The SAME explicit class as public._option_clean_text in the migration. It is
// spelled out rather than `\s` so the two can be compared character for
// character (the registry parity test does), and both are run against
// lib/option-lists/normalisation-cases.json.
// ASCII-only on purpose: written with \u escapes, never raw characters
// (U+2028/U+2029 are JS line terminators and break a regex literal).
export const OPTION_WS_SOURCE = String.raw`[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+`
const OPTION_WS = new RegExp(OPTION_WS_SOURCE, 'g')

/** Same rule as the SQL: every whitespace run becomes one space, then trim spaces. */
export function normalizeOptionLabel(s: string): string {
  return s.replace(OPTION_WS, ' ').replace(/^ | $/g, '')
}

/** Length in Unicode code points, like Postgres char_length() (not UTF-16 units). */
export function optionLabelLength(s: string): number {
  return [...s].length
}

export function validateOptionLabel(s: string): { ok: true; label: string } | { ok: false; error: string } {
  const label = normalizeOptionLabel(s ?? '')
  if (!label) return { ok: false, error: 'Enter a name.' }
  if (optionLabelLength(label) > OPTION_LABEL_MAX) return { ok: false, error: `Keep it to ${OPTION_LABEL_MAX} characters or fewer.` }
  return { ok: true, label }
}

export function sameOptionLabel(a: string, b: string): boolean {
  return normalizeOptionLabel(a).toLowerCase() === normalizeOptionLabel(b).toLowerCase()
}
