// Single source of truth for "which detachment fields are tracked for data
// completeness, and what counts as missing". Shared by the remediation page,
// its tests, and (in spirit) the masterlist preset + dashboard anomaly so the
// definition of "empty client recipients" can never drift. Pure — no I/O.
import type { Detachment } from '@/types/master-lists'
import { isValidPhPhone, normalizePhPhone } from './phone'
import { resolveCiRecipients } from './ci-recipients'
import { TERMINATION_COPY } from './termination'

export type RemediationStatusScope = 'active' | 'terminated'
export type RemediationEditor = 'text' | 'date' | 'email-list' | 'link-out'

export type RemediationFieldKey =
  | 'client_email_recipients' | 'contact_number' | 'email' | 'primary_contact'
  | 'start_date' | 'address_1' | 'coordinates' | 'idof' | 'end_date'
  | 'dtr_filing_start_date'

// The trimmed detachment shape the page actually loads, plus two computed flags.
export type RemediationRow = Pick<
  Detachment,
  'id' | 'name' | 'status' | 'client_id' | 'client_email_recipients'
  | 'contact_number' | 'email' | 'primary_contact' | 'start_date'
  | 'end_date' | 'address_1' | 'latitude' | 'longitude'
  | 'dtr_filing_start_date' | 'dtr_filing_start_source'
> & {
  hasIdof: boolean        // computed: ≥1 idof_entries row for this detachment
  incidentCount: number   // computed: # of sa_critical_incidents for this site
  lastIncidentDate?: string | null // latest sa_critical_incidents.incident_date (display-only)
  lastEmailedAt?: string | null    // latest CI-email attempt ts (display-only)
  lastEmailError?: string | null   // error on the most-recently-emailed incident (display-only)
  client_default_recipients?: string[] | null // client-level CI recipients (for inheritance); display + completeness only
}

export function isActiveStatus(s: string): boolean {
  return s === 'operational' || s === 'single_post'
}

/**
 * Non-blocking "regrowth" nudge: an active site saved with no Critical Incident
 * email recipients means the client is never notified on incidents. Pure.
 */
export function shouldNudgeMissingRecipients(input: {
  status: string
  client_email_recipients: string[] | null | undefined
  client_default_recipients?: string[] | null
}): boolean {
  return isActiveStatus(input.status) &&
    resolveCiRecipients({ site: input.client_email_recipients, client: input.client_default_recipients }).length === 0
}

export const MISSING_RECIPIENTS_NUDGE =
  "This active site has no Critical Incident email recipients — clients won't be notified on incidents. Add recipients →"

/**
 * Non-blocking "mix-up" nudge: the detachment's own email also appears in its
 * Client Incident-email recipients. These are different things (the site's own
 * address vs. who gets Critical Incident notices), so an overlap usually means
 * the two fields were confused. Case-insensitive; blank email never collides. Pure.
 */
export function detachmentEmailCollidesWithClient(input: {
  email: string | null | undefined
  client_email_recipients: string[] | null | undefined
}): boolean {
  const email = (input.email ?? '').trim().toLowerCase()
  if (!email) return false
  return (input.client_email_recipients ?? []).some(
    (e) => e.trim().toLowerCase() === email,
  )
}

export const EMAIL_COLLISION_WARNING =
  "Heads up: the Detachment Email also appears in this site's Client Incident-email recipients. Those are different things (the detachment's own address vs. who receives Critical Incident notices) — double-check you didn't mix up the two fields."

// Fixed tail of the store form's "departed supervisor was not put back" warning: the action builds the text with it and
// the form reads it to know the warning has nothing to do with the email fields.
export const DEPARTED_SUPERVISOR_WARNING_TAIL =
  "marked permanently out, so they were not put back on this store's Supervisors list. Reload the page to see the current list."

// Basic shape check — good enough to catch "no @"/typo entries that silently
// fail to deliver. Not a full RFC validator (intentional).
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function parseEmailList(raw: string): string[] {
  return raw.split(/[,;\n]+/).map((e) => e.trim()).filter(Boolean)
}

export function invalidEmails(list: string[]): string[] {
  return list.filter((e) => !EMAIL_RE.test(e))
}

export function hasInvalidClientEmails(row: RemediationRow): boolean {
  const list = row.client_email_recipients ?? []
  return list.length > 0 && invalidEmails(list).length > 0
}

const blank = (v: string | null | undefined) => (v ?? '').trim().length === 0

export type RemediationField = {
  key: RemediationFieldKey
  label: string
  scope: RemediationStatusScope
  editor: RemediationEditor
  isMissing: (row: RemediationRow) => boolean
  hrefFor?: (row: RemediationRow) => string
  /**
   * Whether this field counts toward the completeness % and `hasDataGap`.
   * Defaults to true. Set false for a field that is a REVIEW QUEUE rather than
   * a data gap — one where the value is already populated (auto-proposed) and
   * the outstanding work is confirm-or-correct. Without the opt-out, adding
   * such a field silently drops every site's completeness score on the day it
   * ships and spikes the data-gap anomaly, which is noise, not signal.
   */
  countsTowardCompleteness?: boolean
}

/** A field counts toward completeness unless it explicitly opts out. */
function counts(f: RemediationField): boolean {
  return f.countsTowardCompleteness !== false
}

export const REMEDIATION_FIELDS: RemediationField[] = [
  {
    key: 'client_email_recipients', label: 'Client email recipients',
    scope: 'active', editor: 'email-list',
    isMissing: (r) =>
      resolveCiRecipients({ site: r.client_email_recipients, client: r.client_default_recipients }).length === 0,
  },
  {
    key: 'contact_number', label: 'Contact number', scope: 'active', editor: 'text',
    isMissing: (r) => blank(r.contact_number),
  },
  {
    key: 'email', label: 'Detachment email', scope: 'active', editor: 'text',
    isMissing: (r) => blank(r.email),
  },
  {
    key: 'primary_contact', label: 'Primary contact', scope: 'active', editor: 'text',
    isMissing: (r) => blank(r.primary_contact),
  },
  {
    key: 'start_date', label: 'Start date', scope: 'active', editor: 'date',
    isMissing: (r) => r.start_date == null,
  },
  {
    key: 'address_1', label: 'Street address', scope: 'active', editor: 'text',
    isMissing: (r) => blank(r.address_1),
  },
  {
    key: 'coordinates', label: 'Map coordinates', scope: 'active', editor: 'link-out',
    isMissing: (r) => r.latitude == null || r.longitude == null,
    hrefFor: () => '/dashboard/admin/clients/detachments/geocoding',
  },
  {
    key: 'idof', label: 'Authorized headcount (IDOF)', scope: 'active', editor: 'link-out',
    isMissing: (r) => r.hasIdof === false,
    hrefFor: (r) => `/dashboard/admin/clients/detachments/${r.id}/idofs/new`,
  },
  {
    key: 'end_date', label: 'Termination date', scope: 'terminated', editor: 'date',
    isMissing: (r) => r.end_date == null,
  },
  {
    key: 'dtr_filing_start_date', label: 'Attendance filing start',
    scope: 'active', editor: 'date',
    // "Missing" here means "not yet eyeballed". Every site that has ever filed
    // attendance already carries an auto-proposed date (source='inferred'), so
    // the job is confirm-or-correct rather than look-it-up-from-nothing. Sites
    // that have never filed have no date at all and also land here.
    isMissing: (r) => r.dtr_filing_start_source !== 'confirmed',
    // A review queue, not a data gap — see countsTowardCompleteness.
    countsTowardCompleteness: false,
  },
]

export function fieldByKey(key: RemediationFieldKey): RemediationField | undefined {
  return REMEDIATION_FIELDS.find((f) => f.key === key)
}

// By-site: the missing fields for a row, limited to the row's status scope.
export function missingFieldsFor(row: RemediationRow): RemediationField[] {
  const scope: RemediationStatusScope = isActiveStatus(row.status) ? 'active' : 'terminated'
  return REMEDIATION_FIELDS.filter((f) => f.scope === scope && f.isMissing(row))
}

/** Number of tracked fields in a status scope (denominator for completeness). */
function scopeFieldCount(scope: RemediationStatusScope): number {
  return REMEDIATION_FIELDS.filter((f) => f.scope === scope && counts(f)).length
}

/** Fraction (0–1) of in-scope tracked fields present for a row. Pure. */
export function completenessScore(row: RemediationRow): number {
  const scope: RemediationStatusScope = isActiveStatus(row.status) ? 'active' : 'terminated'
  const total = scopeFieldCount(scope)
  if (total === 0) return 1
  // Review-queue fields are excluded from both sides of the fraction.
  return (total - missingFieldsFor(row).filter(counts).length) / total
}

/** True when a row is missing ≥1 in-scope tracked field (review queues excluded). */
export function hasDataGap(row: RemediationRow): boolean {
  return missingFieldsFor(row).filter(counts).length > 0
}

export type CompletenessTone = 'ok' | 'warn'
/** Display meta for a completeness badge: rounded pct + tone (full = ok, else warn). */
export function completenessMeta(score: number): { pct: number; tone: CompletenessTone } {
  const pct = Math.round(score * 100)
  return { pct, tone: pct >= 100 ? 'ok' : 'warn' }
}

export type IncidentMetaInput = {
  detachment_id: string | null
  incident_date: string | null
  last_emailed_at: string | null
  last_email_error: string | null
}
export type IncidentMeta = {
  count: number
  lastIncidentDate: string | null
  lastEmailedAt: string | null
  lastEmailError: string | null
}
/**
 * Aggregate raw sa_critical_incidents rows into per-detachment meta. Pure.
 * `lastEmailError` is taken from the row with the MAX `last_emailed_at` (the most
 * recent send attempt), so a later success clears an earlier failure. Rows with a
 * null detachment_id are skipped.
 */
export function aggregateIncidentMeta(rows: IncidentMetaInput[]): Map<string, IncidentMeta> {
  const out = new Map<string, IncidentMeta>()
  const bestEmailedAt = new Map<string, string>()
  for (const r of rows) {
    const id = r.detachment_id
    if (!id) continue
    const cur = out.get(id) ?? { count: 0, lastIncidentDate: null, lastEmailedAt: null, lastEmailError: null }
    cur.count += 1
    if (r.incident_date && (cur.lastIncidentDate === null || r.incident_date > cur.lastIncidentDate)) {
      cur.lastIncidentDate = r.incident_date
    }
    if (r.last_emailed_at && (bestEmailedAt.get(id) === undefined || r.last_emailed_at > bestEmailedAt.get(id)!)) {
      bestEmailedAt.set(id, r.last_emailed_at)
      cur.lastEmailedAt = r.last_emailed_at
      cur.lastEmailError = r.last_email_error
    }
    out.set(id, cur)
  }
  return out
}

// Text columns we allow inline-patching (trim → null when blank).
export const TEXT_KEYS = ['contact_number', 'email', 'primary_contact', 'address_1'] as const
// Date columns (ISO yyyy-mm-dd or null).
export const DATE_KEYS = ['start_date', 'end_date', 'dtr_filing_start_date'] as const

export type RemediationPatch = Partial<
  Record<(typeof TEXT_KEYS)[number] | (typeof DATE_KEYS)[number], string | null>
> & {
  client_email_recipients?: string[]
  // Client-only markers for applyLocal optimistic row-merge after a map pin
  // save. NOT sent through patchDetachmentFields/validatePatch — the picker
  // writes coordinates directly via setDetachmentCoordinates.
  latitude?: number | null
  longitude?: number | null
  // Client-only marker for the optimistic row-merge after a bulk confirm.
  // validatePatch DERIVES this from dtr_filing_start_date and never reads it
  // off the patch — confirmDtrFilingStart writes the column server-side.
  dtr_filing_start_source?: 'inferred' | 'confirmed' | null
}

// Validates and normalises a RemediationPatch. Returns { update } on success or
// { error } on validation failure. Pure — no I/O; geocode_stale is the action's concern.
export function validatePatch(
  patch: RemediationPatch,
): { update: Record<string, unknown> } | { error: string } {
  const update: Record<string, unknown> = {}

  for (const k of TEXT_KEYS) {
    if (k in patch) {
      const v = (patch[k] ?? '').toString().trim()
      if (k === 'contact_number' && v) {
        if (!isValidPhPhone(v)) return { error: 'Enter a valid PH phone number (e.g. 0917 123 4567).' }
        update[k] = normalizePhPhone(v)
      } else {
        update[k] = v.length ? v : null
      }
    }
  }
  for (const k of DATE_KEYS) {
    if (k in patch) {
      const v = (patch[k] ?? '').toString().trim()
      // A termination date can be corrected, never erased (the DB trigger agrees).
      if (k === 'end_date' && !v) return { error: TERMINATION_COPY.cantClear }
      if (v) {
        const ms = Date.parse(v)
        if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== v) {
          return { error: `Invalid date for ${k}` }
        }
      }
      update[k] = v.length ? v : null
    }
  }
  // A human typing this date IS the confirmation — that is the whole point of
  // the field. Clearing it drops back to "never established".
  if ('dtr_filing_start_date' in patch) {
    update.dtr_filing_start_source = update.dtr_filing_start_date ? 'confirmed' : null
  }
  if (patch.client_email_recipients !== undefined) {
    const list = patch.client_email_recipients.map((e) => e.trim()).filter(Boolean)
    const bad = list.filter((e) => !EMAIL_RE.test(e))
    if (bad.length) return { error: `Not a valid email: ${bad.join(', ')}` }
    update.client_email_recipients = list
  }

  if (Object.keys(update).length === 0) return { error: 'Nothing to update' }
  return { update }
}

/**
 * Build a RemediationRow from a raw detachment DB row plus computed-join data.
 * Shared by the data-completeness page (toRow lambda) and the weekly cron
 * mapper — keeping both call sites in sync so adding a field to RemediationRow
 * only requires updating this one function.
 */
export function buildRemediationRow(
  d: any,
  idofDetachmentIds: Set<string>,
  incidentMeta: Map<string, IncidentMeta>,
): RemediationRow {
  const im = incidentMeta.get(d.id)
  return {
    id: d.id, name: d.name, status: d.status, client_id: d.client_id ?? null,
    client_email_recipients: d.client_email_recipients ?? [],
    contact_number: d.contact_number ?? null, email: d.email ?? null,
    primary_contact: d.primary_contact ?? null, start_date: d.start_date ?? null,
    end_date: d.end_date ?? null, address_1: d.address_1 ?? null,
    dtr_filing_start_date: d.dtr_filing_start_date ?? null,
    dtr_filing_start_source: d.dtr_filing_start_source ?? null,
    latitude: d.latitude ?? null, longitude: d.longitude ?? null,
    hasIdof: idofDetachmentIds.has(d.id),
    incidentCount: im?.count ?? 0,
    lastIncidentDate: im?.lastIncidentDate ?? null,
    lastEmailedAt: im?.lastEmailedAt ?? null,
    lastEmailError: im?.lastEmailError ?? null,
    client_default_recipients: d.client_default_recipients ?? null,
  }
}

// De-duplicated, sorted union of client_email_recipients across all active sibling
// rows (same client_id, excluding excludeId). Returns [] when clientId is null.
export function siblingRecipientUnion(
  rows: RemediationRow[],
  clientId: string | null,
  excludeId: string,
): string[] {
  if (clientId === null) return []
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.id === excludeId) continue
    if (r.client_id !== clientId) continue
    if (!isActiveStatus(r.status)) continue
    for (const e of r.client_email_recipients ?? []) {
      const trimmed = e.trim()
      if (trimmed) seen.add(trimmed)
    }
  }
  return Array.from(seen).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}
