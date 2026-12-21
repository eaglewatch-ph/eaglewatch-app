// Pure display helpers for the Email Activity Log. NO I/O, NO next/headers — safe
// to import from the server page, the CSV export route, and unit tests alike.
// Single source of truth for how a logged email row is labeled and linked.
import { MAX_EMAIL_ATTEMPTS } from './email-retry-policy'

/** Coarse `source` bucket → friendly label. Mirrors (and supersedes) the map that
 *  used to live inline in the email-log page; new buckets added for the labeled sites. */
export const SOURCE_LABELS: Record<string, string> = {
  admin: 'Admin',
  personal: 'Personal',
  supervisor: 'Supervisor',
  incident: 'Critical Incident',
  digest: 'Digest',
  ddo: 'DDO Document',
  website: 'Website',
  dmc: 'DMC',
  share: 'Share Link',
  test: 'Test Copy',
  training: 'Training',
}

/** Plain label for a suppress reason where the raw word reads badly; every other reason shows as logged. */
export function emailLogReasonLabel(reason: string): string {
  if (reason === 'daily_reserve') return 'Held — daily limit'
  if (reason === 'given_up') return `Given up after ${MAX_EMAIL_ATTEMPTS} tries`
  return reason
}

/** Friendly labels for email-only `kind`s that are NOT notification-registry kinds
 *  (the registry provides labels for the rest, looked up at read time). */
export const EMAIL_KIND_LABELS: Record<string, string> = {
  'incident.report': 'Critical Incident',
  'incident.test_copy': 'Critical Incident (Test)',
  // Pre-existing digest send (logged source:'admin', kind:'website.leads_digest'); its
  // registry label isn't keyed admin:* so it would otherwise fall back to just "Admin".
  'website.leads_digest': 'Website Leads Digest',
  'website.proposal_sent': 'Proposal Sent',
  'website.survey_reminder': 'Survey Reminder',
  'website.lead_instant': 'Instant Lead Alert',
  'website.applicant_status': 'Applicant Update',
  'dmc.sign_link': 'DMC Sign Link',
  'ci.share_link': 'CI Share Link',
  'uir.share_link': 'UIR Share Link',
  'inspection.share_link': 'Inspection Share Link',
  'training.invite': 'Training Invite',
  'ddo.delivery': 'DDO Document',
  'ddo.delivery_test': 'DDO Delivery Test',
  'notification.test_copy': 'Test Copy',
  'notification.test_copy_all': 'Test Copy (All)',
  'discipline.nudge.test_copy': 'Discipline Nudge (Test)',
}

/**
 * Resolve the human label for a log row. Order:
 * registry label → email-kind label → source label → raw kind → raw source → em-dash.
 */
export function resolveEmailLogLabel(args: {
  source: string | null
  kind: string | null
  registryLabel?: string | null
}): string {
  const { source, kind, registryLabel } = args
  if (kind) {
    if (registryLabel) return registryLabel
    if (EMAIL_KIND_LABELS[kind]) return EMAIL_KIND_LABELS[kind]
  }
  if (source && SOURCE_LABELS[source]) return SOURCE_LABELS[source]
  if (kind) return kind
  if (source) return source
  return '—'
}

/** Resource type → builder for the admin detail URL. Only types with a real
 *  per-record page are linkable; everything else resolves to null (label-only). */
const RESOURCE_HREF_BUILDERS: Record<string, (id: string) => string> = {
  sa_critical_incident: (id) => `/dashboard/reports/securityassistant/critical-incident/${id}`,
  employees: (id) => `/dashboard/admin/human-resources/employees/${id}`,
  guard_movement: (id) => `/dashboard/admin/deployment/guard-movement/${id}`,
}

/** Build the admin deep-link for a logged resource, or null when not linkable. */
export function resolveEmailLogResourceHref(
  resourceType: string | null | undefined,
  resourceId: string | null | undefined,
): string | null {
  if (!resourceType || !resourceId) return null
  const build = RESOURCE_HREF_BUILDERS[resourceType]
  return build ? build(resourceId) : null
}

/** Whether a send is a diagnostic/test copy (drives the "Test" chip + hide toggle). */
export function isTestSend(source: string | null | undefined, kind: string | null | undefined): boolean {
  if (source === 'test') return true
  if (!kind) return false
  return kind.endsWith('.test_copy') || kind.endsWith('.test_copy_all') || kind.endsWith('.delivery_test')
}
