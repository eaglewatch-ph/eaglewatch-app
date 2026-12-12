// What a <time dateTime> may carry: only a VALID HTML value. toISOString() prints a four-digit year only for 0000–9999
// ("+010000-…" / "-000001-…" outside it) and HTML wants a year above 0, so an instant outside 0001–9999 gets null and the
// element renders a plain <span> — its text is the helper's own either way. No imports, no clock: engine-independent.
export function htmlInstantOf(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null
  const iso = d.toISOString()
  return /^\d{4}-/.test(iso) && !iso.startsWith('0000-') ? iso : null
}

/** The PHT calendar day ("YYYY-MM-DD") of an instant as a valid HTML date, or null. Null too within 8 h of the largest
 *  Date: the +8 h shift is itself Invalid there, and phtDateOf's toISOString() would throw RangeError mid-render. */
export function htmlPhtDayOf(d: Date): string | null {
  const shifted = htmlInstantOf(new Date(d.getTime() + 8 * 3600 * 1000))
  return shifted === null ? null : shifted.slice(0, 10)
}
