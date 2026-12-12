// Pure helpers for the legacy Client ID (clients.client_number) and Client Groups. No I/O; browser-safe.
// Spec docs/superpowers/specs/2026-10-19-client-ids-groups-design.md §3.1, §5.2.
import { UUID_RE } from '@/lib/uuid'

export const CLIENT_NUMBER_ERROR = 'Client ID must be a whole number greater than 0'
/** updateClient's "the client row was written, only the screening criteria failed" result. Shared so the edit form can
 *  tell that its identifiers were saved and re-seed its stale-form guard from them. */
export const CLIENT_SAVED_CRITERIA_FAILED = 'Client saved, but screening criteria could not be saved. Open the client and try again.'
export const GROUP_GONE_ERROR = 'That group no longer exists. Reload and pick another.'
const MAX_INT = 2147483647

/** A spreadsheet or form value -> Client ID. Accepts 53, "053", "53.0", "1,053", "1 053". Blank -> null. */
export function parseClientNumber(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw == null) return { ok: true, value: null }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1 || raw > MAX_INT) return { ok: false }
    return { ok: true, value: raw }
  }
  let s = String(raw).trim()
  if (s === '') return { ok: true, value: null }
  // Thousands separators only in proper groups of three: "1,053" / "1 053", never "1,05".
  if (/^\d{1,3}([, ]\d{3})+(\.0+)?$/.test(s)) s = s.replace(/[, ]/g, '')
  s = s.replace(/\.0+$/, '')
  if (!/^\d{1,10}$/.test(s)) return { ok: false }
  const n = Number(s)
  if (n < 1 || n > MAX_INT) return { ok: false }
  return { ok: true, value: n }
}

export function normalizeGroupName(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/\s+/g, ' ')
}

export type FieldChange<T> = { kind: 'absent' } | { kind: 'clear' } | { kind: 'set'; value: T }

/** Presence decides (FormData.has), never truthiness: absent = leave alone, blank = clear, value = set. */
export function parseClientIdentityFields(fd: FormData):
  { clientNumber: FieldChange<number>; clientGroupId: FieldChange<string> } | { error: string } {
  let clientNumber: FieldChange<number> = { kind: 'absent' }
  if (fd.has('client_number')) {
    const parsed = parseClientNumber(fd.get('client_number'))
    if (!parsed.ok) return { error: CLIENT_NUMBER_ERROR }
    clientNumber = parsed.value == null ? { kind: 'clear' } : { kind: 'set', value: parsed.value }
  }
  let clientGroupId: FieldChange<string> = { kind: 'absent' }
  if (fd.has('client_group_id')) {
    const raw = String(fd.get('client_group_id') ?? '').trim()
    if (raw === '') clientGroupId = { kind: 'clear' }
    else if (!UUID_RE.test(raw)) return { error: GROUP_GONE_ERROR }
    else clientGroupId = { kind: 'set', value: raw }
  }
  return { clientNumber, clientGroupId }
}

type DbError = { code?: string; message?: string; details?: string } | null | undefined

/** PostgREST carries the constraint name in message/details, not in a `constraint` field. */
export function isClientNumberTaken(error: DbError): boolean {
  return error?.code === '23505' && `${error.message ?? ''} ${error.details ?? ''}`.includes('clients_client_number_key')
}

export function clientNumberFromDetails(details: string | undefined): number | null {
  const m = /\(client_number\)=\((\d+)\)/.exec(details ?? '')
  return m ? Number(m[1]) : null
}

export type ImportRpcErrorKind = 'taken' | 'stale' | 'busy' | 'denied' | 'invalid' | 'unknown'

export function importRpcErrorKind(error: DbError): ImportRpcErrorKind {
  if (isClientNumberTaken(error)) return 'taken'
  switch (error?.code) {
    case 'P0001': return error.message === 'client_ids_import_stale' ? 'stale' : 'unknown'
    case '40P01': case '40001': return 'busy'
    case '42501': return 'denied'
    case '22023': return 'invalid'
    default: return 'unknown'
  }
}

export const IMPORT_ERROR_TEXT: Record<ImportRpcErrorKind, string> = {
  taken: 'A Client ID in this import was taken by another company after your preview. Review the updated preview.',
  stale: 'Something changed since you loaded this; review the updated preview.',
  busy: 'Another change was in progress. Try again.',
  denied: 'You are not permitted to import Client IDs.',
  invalid: 'This import could not be applied. Reload the page and start again.',
  unknown: 'Could not apply the import. Nothing was changed. Try again.',
}
