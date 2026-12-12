// A guard slot / history line can hold a phone number and NO name (migration B moved numbers typed into the name
// field to the phone column and left the name NULL). Every slot reader and screen shows this label instead of an
// empty string, so the row stays visible and clickable.
export const NO_NAME_LABEL = '(no name)'

/** The name to SHOW: the trimmed stored name, or `(no name)` when it is NULL or blank. Never use it as an identity. */
export function guardNameLabel(name: string | null | undefined): string {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  return trimmed === '' ? NO_NAME_LABEL : trimmed
}

/**
 * History-line side: a stored name, else `(no name)` when the line carries a phone (a name-less number), else the em dash
 * that means "nobody there" (the empty side of an assign / remove).
 * With the phone read unavailable the phone is unknown, not absent: a blank name on a side that holds someone
 * (`sideEmpty` false: not the old side of an assign nor the new side of a remove) is still "(no name)".
 */
export function historySideLabel(
  name: string | null | undefined,
  phone: string | null | undefined,
  opts?: { phonesUnavailable: boolean; sideEmpty: boolean },
): string {
  if (typeof name === 'string' && name.trim() !== '') return name.trim()
  if (opts?.phonesUnavailable && !opts.sideEmpty) return NO_NAME_LABEL
  return typeof phone === 'string' && phone.trim() !== '' ? NO_NAME_LABEL : '—'
}
