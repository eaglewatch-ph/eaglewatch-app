// lib/idof/confirmed-by-name.ts
// Who at Accounting acknowledged an IDOF line (idof_entries.accounting_confirmed_by_name): a typed free-text name, not a
// profile (the person is usually not an app user). Pure: safe for client components, server actions and tests.
// The database CHECK (idof_entries_accounting_confirmed_by_name_chk) is the backstop: NULL, or 1..120 characters after btrim.

export const ACK_BY_NAME_MAX = 120

export const ACK_BY_NAME_TOO_LONG = `"Acknowledged by" is too long: use at most ${ACK_BY_NAME_MAX} characters.`

/** A raw form/action value as the stored value: trimmed, blank -> null. Not length-checked (see ackByNameTooLong). */
export function cleanAckByName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const t = raw.trim()
  return t ? t : null
}

export function ackByNameTooLong(name: string | null): boolean {
  return name !== null && name.length > ACK_BY_NAME_MAX
}
