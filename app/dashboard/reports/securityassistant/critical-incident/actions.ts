'use server'

import { mediaFolder, mediaOwnerId, mediaPath, parseMediaRef, sameMediaKey, type MediaBucket } from '@/lib/storage/media-ref'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { isOwnStorageUrl } from '@/lib/storage/own-storage-url'
import { safeExtension } from '@/lib/storage/safe-extension'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { withSiteContacts } from '@/lib/critical-incidents/site-contacts'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin, requireUser, getAdminContext } from '@/lib/auth'
import { readOwnProfileEmail } from '@/lib/own-profile-email'
import { requireSettingsEditAction, requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { sendIncidentEmail } from '@/lib/email'
import { buildIncidentEmailHtml, buildIncidentEmailSubject } from '@/lib/critical-incidents/incident-email-template'
import type { ReviewStatus, IncidentStatus } from '@/types/reports'
import {
  buildCiStatusPatch, buildCiReviewRollbackPatch, CI_STATUS_CONFLICT, CI_REVIEW_CLAIM_LOST, CI_STATUS_RECHECK_FAILED,
  CI_REVIEW_EMAIL_IN_FLIGHT, CI_EMAIL_SEND_INDETERMINATE, CI_EMAIL_SEND_LEASE_MS, isReviewEmailInFlight, ciEmailSendNotAfter, hasLiveEmailSendClaim,
  CI_BULK_STATUS_CAP, CI_BULK_EMAIL_CAP, CI_BULK_READ_FAILED, tooManySelected, ciEmailActionNotAfter, hasTimeForBulkEmailRow,
  type CiReviewSnapshot, type CiStatusPatch, type CiBulkResult, type CiClaimOutcome,
} from '@/lib/critical-incidents/status-transition'
import { buildIncidentNarrative } from '@/lib/reports/incident-summary'
import { phtLocalToIso } from '@/lib/datetime/pht'
import { assertCanEditCi } from '@/lib/reports/edit-gates'
import { CI_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { gateCiFiling } from '@/lib/reports/filing-gates'
import { recordFilingFromForm } from '@/lib/ai-grammar/record-filing'
import { buildNarrativePatch } from '@/lib/reports/narrative-patch'
import {
  CI_NARRATIVE_SELECT, explainZeroRowUpdate, pickNarrative, type NarrativeSaveResult,
} from '@/lib/reports/narrative-save'
import {
  ALWAYS_NOTIFY_EMAIL,
  assembleIncidentRecipients,
  buildIncidentRecipients,
  hasClientAudience,
  normalizeRecipientPrefs,
  isLikelyValidEmail,
  parseEmailList,
  AUTO_GROUP_KEYS,
  FIXED_CHANNEL,
  type AutoGroupKey,
  type RecipientChannel,
  type RecipientPrefs,
  type GroupPref,
} from '@/lib/reports/incident-recipients'
import type {
  BulkRecipientPreviewData,
  BulkRecipientVariant,
} from '@/lib/reports/bulk-recipient-preview'
import { resolveCiRecipients } from '@/lib/detachments/ci-recipients'
import { ensureCiShareLinkForEmail } from '@/lib/critical-incidents/ensure-share-link'
import { incidentEmailMediaForPreview, incidentEmailMediaForSend } from '@/lib/critical-incidents/incident-email-media'
import { resolveIncidentShareLink, onceAsync } from '@/lib/critical-incidents/incident-share-link'
import { selectInChunks, selectAllInChunks, chunkIds } from '@/lib/supabase/chunked-in'
import { partitionReassign, buildReassignPatch, REASSIGN_CAP } from '@/lib/reports/reassign'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { emailDeliveryAvailable } from '@/lib/notifications/email'
import { getDeliveryForMessages, getKnownBouncedLookup } from '@/lib/notifications/delivery-status'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'

const LIST_PATH = '/dashboard/reports/securityassistant/critical-incident'

/**
 * Map `auth.users` ids (an incident's `submitted_by`) → that account's email,
 * read with the service-role client so it resolves regardless of the caller's
 * RLS reach on `profiles`. Used to auto-add the reporting SA as a To recipient.
 * Degrades to an empty map when the service-role key is absent.
 */
async function submitterEmailMap(userIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = [...new Set(userIds.filter((id): id is string => !!id))]
  if (ids.length === 0 || !hasAdminClient()) return out
  const admin = createAdminClient()
  try {
    // Chunked + paged: a bulk send resolves up to the whole selection's submitters, and 100+
    // UUIDs in one .in() is silently truncated by the URL limit (CLAUDE.md).
    const data = await selectAllInChunks<{ id: string; email: string | null }>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any).from('profiles').select('id, email').in('id', chunk))
    for (const r of data) {
      if (r.email) out.set(r.id, r.email)
    }
  } catch (e) {
    // Same degrade as the missing service-role key (no auto-added SA), but no longer silent.
    console.error('[ci-email] submitter email lookup failed', { error: e })
  }
  return out
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Supa = any

/** A failed recipients read: never answered as a missing incident. */
const RECIPIENTS_UNREAD = 'Could not read the recipients. Try again.'
const RECIPIENTS_UNREAD_NOT_SENT = 'Could not read the recipients. Nothing was sent. Try again.'

/**
 * Configured standing "always-notify" To mailbox(es) from app_settings.
 * Absent key → the default ops mailbox; an explicitly-blank value → [] (off).
 */
async function configuredAlwaysToEmails(supabase: Supa): Promise<string[]> {
  const { data } = await supabase
    .from('app_settings').select('value').eq('key', 'critical_incident_always_emails').maybeSingle()
  const raw = (data as { value?: string } | null)?.value
  if (raw === undefined || raw === null) return [ALWAYS_NOTIFY_EMAIL]
  return parseEmailList(raw)
}

/** Trim and drop blanks from a client's standing address list. */
function normalizeClientList(list: string[] | null | undefined): string[] {
  return (list ?? []).map((s) => s.trim()).filter(Boolean)
}

/** The field set IncidentEmailFields renders from (+ id, submitted_by) — one
 *  string so the settings-test / bulk-email / bulk-resend selects can't drift. */
const CI_EMAIL_SELECT_FIELDS = 'id, submitted_by, risk_category, incident_type, incident_date, created_at, resolved_at, criticality_rating, agency_rating, guard_rating, photo_urls, video_urls, cctv_form_url, cctv_requested, cctv_given_to_police, who_text, what_text, when_text, where_text, why_text, how_text, investigation_result, actions_taken, recommendation, resolution_notes, incident_ref, time_spent_mins, latitude, longitude, detachments(id, name, client_id), security_assistants:employees(full_name)'

/** Deliberately minimal — the bulk preview resolves *recipients*, not a send,
 *  so it does NOT reuse CI_EMAIL_SELECT_FIELDS (photos/videos/narrative text).
 *  Do not "helpfully" consolidate this back into the big one. */
const CI_RECIPIENT_PREVIEW_SELECT_FIELDS = 'id, submitted_by, detachment_id, detachments(id, name, client_id)'

/** Display + body fields needed to render an incident email. */
type IncidentEmailFields = {
  submitted_by: string | null
  risk_category: string; incident_type: string | null; incident_date: string
  created_at: string; resolved_at: string | null; photo_urls: string[] | null
  criticality_rating: number | null; agency_rating: number | null; guard_rating: number | null
  video_urls: string[] | null; cctv_form_url: string | null
  cctv_requested: boolean | null; cctv_given_to_police: boolean | null
  who_text: string | null; what_text: string | null; when_text: string | null
  where_text: string | null; why_text: string | null; how_text: string | null
  investigation_result: string | null; actions_taken: string | null; recommendation: string | null
  resolution_notes: string | null; incident_ref: string | null; time_spent_mins: number | null
  latitude: number | null; longitude: number | null
  detachments: {
    name: string
    email: string | null
    client_email_recipients: string[] | null
    client_id: string | null
    clients: {
      client_email_recipients: string[] | null
      client_email_cc: string[] | null
      client_email_bcc: string[] | null
    } | null
  } | null
  security_assistants: { full_name: string } | null
}

/** The classification + assessment + 5W+H payload slice, shared by the live
 *  send, the preview and the settings test copy so the three can't drift. */
function incidentEmailBodyFields(inc: IncidentEmailFields) {
  return {
    incidentType: inc.incident_type,
    criticalityRating: inc.criticality_rating,
    agencyRating: inc.agency_rating,
    guardRating: inc.guard_rating,
    narrative: buildIncidentNarrative(inc),
    investigationResult: inc.investigation_result,
    actionsTaken: inc.actions_taken,
    recommendation: inc.recommendation,
    cctvRequested: inc.cctv_requested,
    cctvGivenToPolice: inc.cctv_given_to_police,
    resolutionNotes: inc.resolution_notes,
    incidentRef: inc.incident_ref,
    timeSpentMins: inc.time_spent_mins,
    latitude: inc.latitude,
    longitude: inc.longitude,
  }
}

const CI_FILE_REFUSED = 'One of the attached files could not be accepted. Remove it, add the photo or video again, then save.'

/** True when a save would add a file reference it may not: a NEW one has to be a stored file of ours, in the column's bucket and
 *  folder, uploaded by the person saving, and a full link has to be on this project's own storage. A value already on the row,
 *  as the same text or as the same file in another stored form, stays, whoever uploaded it. */
function addsForeignFile(
  values: readonly (string | null)[], bucket: MediaBucket, folder: string, userId: string, onRow: readonly (string | null)[] = [],
): boolean {
  const kept = new Set(onRow.filter((v): v is string => !!v).map((v) => sameMediaKey(v, bucket)))
  return values.some((value) => {
    if (!value || onRow.includes(value)) return false
    if (/^https?:\/\//i.test(value) && !isOwnStorageUrl(value)) return true
    const ref = parseMediaRef(value, bucket)
    if (ref && kept.has(`${ref.bucket}/${ref.key}`)) return false
    if (!ref) return !kept.has(value)
    return ref.bucket !== bucket || mediaFolder(ref.bucket, ref.key) !== folder || mediaOwnerId(ref.bucket, ref.key) !== userId
  })
}

/**
 * Read auto-group include/channel toggles off a submitted FormData.
 * The send/resend UI mirrors hidden inputs `include_<key>` = "true"|"false"
 * and `<key>_channel` = "to"|"cc"|"bcc". Absent keys → defaults (include=true,
 * channel=to). Groups in FIXED_CHANNEL ignore the submitted channel entirely —
 * the pure layer clamps it, so a forged field cannot reroute a BCC list.
 */
function readGroupPrefsFromForm(formData: FormData): RecipientPrefs {
  const grp = (k: AutoGroupKey): GroupPref => ({
    include: formData.has(`include_${k}`)
      ? formData.get(`include_${k}`) === 'true' || formData.get(`include_${k}`) === 'on'
      : true,
    channel: FIXED_CHANNEL[k] ?? (formData.get(`${k}_channel`) === 'cc' ? 'cc' : 'to'),
  })
  return {
    detachment_email: grp('detachment_email'),
    client_recipients: grp('client_recipients'),
    sa_ops: grp('sa_ops'),
    client_cc: grp('client_cc'),
    client_bcc: grp('client_bcc'),
  }
}

type RecipientInput = {
  inc: IncidentEmailFields
  submitterEmail?: string | null
  alwaysToEmails: string[]
  toRaw?: string | null
  ccRaw?: string | null
  bccRaw?: string | null
  groups?: Partial<Record<AutoGroupKey, { include?: boolean; channel?: RecipientChannel }>>
}

/** The exact To/CC/BCC a send would use — the claim paths call this BEFORE they
 *  write, so an email with nobody on To is refused without touching the row. */
function resolveIncidentRecipientSet(p: RecipientInput) {
  const clientEmails = resolveCiRecipients({
    site: p.inc.detachments?.client_email_recipients,
    client: p.inc.detachments?.clients?.client_email_recipients,
  })
  // Client-level standing CC/BCC. These do NOT go through resolveCiRecipients:
  // a site's own recipient list replaces the client-level TO list, but must not
  // suppress client-wide policy addresses (regional manager, compliance
  // archive) — those exist precisely to see every incident for the client.
  const clientCcEmails = normalizeClientList(p.inc.detachments?.clients?.client_email_cc)
  const clientBccEmails = normalizeClientList(p.inc.detachments?.clients?.client_email_bcc)
  const { to, cc, bcc, groupPrefs } = assembleIncidentRecipients({
    submitterEmail: p.submitterEmail,
    alwaysToEmails: p.alwaysToEmails,
    clientEmails, clientCcEmails, clientBccEmails,
    detachmentEmail: p.inc.detachments?.email,
    toRaw: p.toRaw, ccRaw: p.ccRaw, bccRaw: p.bccRaw,
    groups: p.groups,
  })
  return { to, cc, bcc, groupPrefs, clientEmails, clientCcEmails, clientBccEmails }
}

/**
 * Resolve recipients, send one incident email, snapshot the recipients on the
 * incident, and write an audit-log row. Shared by every send path so the
 * recipient set + audit trail are identical everywhere. Best-effort send
 * (a Resend failure is logged, never thrown).
 *
 * Every caller holds the incident's send claim (claimEmailSend) and passes its token: the snapshot is written only while
 * that token is still the row's claim (a sender whose claim was taken over cannot overwrite newer recipients), and a
 * DELIVERED send clears the claim in the same UPDATE (no extra round trip). A failed send leaves the claim to the caller
 * (the review path's rollback clears it, the resend paths release it).
 */
async function dispatchIncidentEmail(params: RecipientInput & {
  supabase: Supa
  userId: string
  incidentId: string
  now: string
  mode: 'single' | 'resend' | 'bulk' | 'bulk_resend'
  /** Bulk loops pass a once-per-request reader; single sends use the default. */
  deliveryAvailable?: () => Promise<boolean>
  /** Resend Idempotency-Key for the send (see IncidentEmailPayload.idempotencyKey). */
  idempotencyKey?: string
  /** The send claim this send runs under; `notAfter` is the sender-side deadline (see ciEmailSendNotAfter). */
  claim: { token: string; notAfter: number }
  /** The status the caller claimed for: the post-send snapshot is written only while the row is still in it. */
  expectStatus: string | null
}): Promise<{ to: string[]; cc: string[]; bcc: string[]; emailOk: boolean; emailError: string | null; indeterminate: boolean }> {
  const { supabase, userId, incidentId, inc, now, mode } = params

  const { to, cc, bcc, groupPrefs, clientEmails, clientCcEmails, clientBccEmails } = resolveIncidentRecipientSet(params)

  // EMPTY-TO GUARD: if nobody would receive the email, abort without sending.
  if (to.length === 0) {
    return { to: [], cc, bcc, emailOk: false, emailError: 'no-recipients', indeterminate: false }
  }

  const reportUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'}${LIST_PATH}/${incidentId}`

  // Public share-link decision (client on the email + delivery available): see
  // resolveIncidentShareLink. Every client-side address counts — TO, standing CC and BCC.
  const shareLink = await resolveIncidentShareLink({
    incidentId, userId, to, cc, bcc,
    allClientEmails: [...clientEmails, ...clientCcEmails, ...clientBccEmails],
    deliveryAvailable: params.deliveryAvailable ?? emailDeliveryAvailable,
  })

  const allClientEmails = [...clientEmails, ...clientCcEmails, ...clientBccEmails]
  // The files are read now, inside the send's deadline, and travel as attachments.
  const { media, attachments } = await incidentEmailMediaForSend(inc, { notAfter: params.claim.notAfter })

  const sendResult = await sendIncidentEmail({
    recipientEmails: to,
    ccEmails: cc,
    bccEmails: bcc,
    riskCategory: inc.risk_category,
    incidentDate: inc.incident_date,
    reportedAt: inc.created_at,
    resolvedAt: inc.resolved_at,
    ...media,
    attachments,
    staffOnly: !hasClientAudience(allClientEmails, to, cc, bcc),
    shareUrl: shareLink?.url ?? null,
    shareExpiresAt: shareLink?.expiresAt ?? null,
    locationName: inc.detachments?.name ?? null,
    saName: inc.security_assistants?.full_name ?? null,
    ...incidentEmailBodyFields(inc),
    reportUrl,
    incidentId,
    kind: 'incident.report',
    idempotencyKey: params.idempotencyKey,
    notAfter: params.claim.notAfter,
  })
  const emailError = sendResult.ok ? null : (sendResult.error ?? 'Email delivery failed')

  // Snapshot who the incident email went to + whether delivery succeeded
  // (audit trail + the "Last Emailed" card surface this on the report).
  // Everything from here is BOOKKEEPING: the email has already gone out (or definitively failed),
  // so a failure below is logged and never reaches the caller — a delivered email must not look
  // like a failed send (the review path would roll the incident back over it).
  try {
    let snapshot = supabase
      .from('sa_critical_incidents')
      .update({
        last_emailed_at: now, last_emailed_by: userId,
        last_email_recipients: { to, cc, bcc, ...(sendResult.providerMessageId ? { messageId: sendResult.providerMessageId } : {}), ...(shareLink ? { shareLink: { expires_at: shareLink.expiresAt } } : {}) },
        last_email_error: emailError,
        // delivered ⇒ the send is over: clear the claim with the snapshot
        ...(sendResult.ok ? { email_send_claim: null, email_send_claimed_at: null } : {}),
      } as never)
      .eq('id', incidentId).eq('email_send_claim', params.claim.token)
    // A review send is fenced on its status too (a reopen that got in after the lease ran out must not take this snapshot).
    // Any other send keeps the resolved <-> unresolved toggle allowed (the database permits it mid-send, and it must not drop the
    // recipients of an email that went out) but never overwrites a review that moved the row into email_sent meanwhile.
    snapshot = params.expectStatus === 'email_sent' ? snapshot.eq('status', 'email_sent') : snapshot.or('status.is.null,status.neq.email_sent')
    const { data: snapshotRows, error: snapshotErr } = await snapshot.select('id')
    if (snapshotErr) {
      console.error('[ci-email] last_emailed snapshot not written', { id: incidentId, error: snapshotErr })
      // the claim was not cleared with it: free the row now rather than leave it blocked for the rest of the lease
      if (sendResult.ok) await releaseEmailSend(supabase, incidentId, params.claim.token)
    } else if (Array.isArray(snapshotRows) && snapshotRows.length === 0) {
      console.error('[ci-email] send claim was no longer ours (or the row changed status) at the snapshot: not written', { id: incidentId })
      if (sendResult.ok) await releaseEmailSend(supabase, incidentId, params.claim.token)
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.critical_incident.email_sent,
      resourceType: 'sa_critical_incident',
      resourceId: incidentId,
      metadata: { to, cc, bcc, mode, delivery: sendResult.ok ? 'sent' : 'failed', ...(emailError ? { error: emailError } : {}), recipientGroups: groupPrefs, ...(shareLink ? { shareLink: { expires_at: shareLink.expiresAt, minted: shareLink.minted } } : {}) },
    })
  } catch (e) {
    console.error('[ci-email] post-send bookkeeping threw', { id: incidentId, error: e })
    if (sendResult.ok) await releaseEmailSend(supabase, incidentId, params.claim.token)
  }

  return { to, cc, bcc, emailOk: sendResult.ok, emailError, indeterminate: sendResult.indeterminate === true }
}

/**
 * Auto-added To recipients for an incident (reporting SA + configured ops
 * mailbox), resolved server-side. Powers the "always sent to" preview in the
 * send/resend panels. Admin-gated.
 */
export async function getIncidentAutoRecipients(incidentId: string): Promise<{
  to: string[]
  detachmentEmail: string | null
  clientRecipients: string[]
  clientCc: string[]
  clientBcc: string[]
  saOps: string[]
  invalid: { key: AutoGroupKey; email: string }[]
  bounced: { email: string; occurredAt: string; reason: string | null }[]
  /** True when the bounce lookup errored — `bounced` is then empty because it could not be checked. */
  bounceCheckFailed?: boolean
}> {
  const empty = {
    to: [] as string[],
    detachmentEmail: null as string | null,
    clientRecipients: [] as string[],
    clientCc: [] as string[],
    clientBcc: [] as string[],
    saOps: [] as string[],
    invalid: [] as { key: AutoGroupKey; email: string }[],
    bounced: [] as { email: string; occurredAt: string; reason: string | null }[],
  }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return empty
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return empty
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return empty

  const { data: incident, error: incidentError } = await withSiteContacts(await supabase
    .from('sa_critical_incidents')
    .select('submitted_by, detachments(id, client_id)')
    .eq('id', incidentId)
    .is('deleted_at', null)
    .maybeSingle())
  if (incidentError) throw new Error(RECIPIENTS_UNREAD)
  if (!incident) return empty

  const inc = incident as unknown as {
    submitted_by: string
    detachments: {
      email: string | null
      client_email_recipients: string[] | null
      clients: {
        client_email_recipients: string[] | null
        client_email_cc: string[] | null
        client_email_bcc: string[] | null
      } | null
    } | null
  }

  const [emailMap, always, { data: notifSettings }] = await Promise.all([
    submitterEmailMap([inc.submitted_by]),
    configuredAlwaysToEmails(supabase),
    supabase
      .from('notification_settings')
      .select('emails, cc_emails, bcc_emails')
      .eq('type', 'critical_incident')
      .maybeSingle<{ emails: string | null; cc_emails: string | null; bcc_emails: string | null }>(),
  ])

  const saOpsRaw = [emailMap.get(inc.submitted_by), ...always].filter(Boolean) as string[]
  const clientRaw = resolveCiRecipients({
    site: inc.detachments?.client_email_recipients,
    client: inc.detachments?.clients?.client_email_recipients,
  })
  const clientCcRaw = normalizeClientList(inc.detachments?.clients?.client_email_cc)
  const clientBccRaw = normalizeClientList(inc.detachments?.clients?.client_email_bcc)
  const detRaw = inc.detachments?.email ?? null

  const invalid: { key: AutoGroupKey; email: string }[] = []
  const keep = (key: AutoGroupKey, e: string | null | undefined): boolean => {
    if (!e) return false
    if (isLikelyValidEmail(e)) return true
    invalid.push({ key, email: e })
    return false
  }
  const saOps = saOpsRaw.filter((e) => keep('sa_ops', e))
  const clientRecipients = clientRaw.filter((e) => keep('client_recipients', e))
  const clientCc = clientCcRaw.filter((e) => keep('client_cc', e))
  const clientBcc = clientBccRaw.filter((e) => keep('client_bcc', e))
  const detachmentEmail = detRaw && keep('detachment_email', detRaw) ? detRaw : null

  const { to } = buildIncidentRecipients({
    autoGroups: [
      { key: 'sa_ops', emails: saOps, include: true, channel: 'to' },
      { key: 'client_recipients', emails: clientRecipients, include: true, channel: 'to' },
      { key: 'client_cc', emails: clientCc, include: true, channel: 'cc' },
      { key: 'client_bcc', emails: clientBcc, include: true, channel: 'bcc' },
      { key: 'detachment_email', emails: detachmentEmail ? [detachmentEmail] : [], include: true, channel: 'to' },
    ],
  })
  // Compose-time bounce warnings (spec §5): check every address the form
  // will DISPLAY at load — auto groups + the saved manual To/CC/BCC prefills.
  // Freshly-typed addresses are deliberately not covered (stated limitation).
  const savedManualTo = parseEmailList(notifSettings?.emails)
  const savedManualCc = parseEmailList(notifSettings?.cc_emails)
  const savedManualBcc = parseEmailList(notifSettings?.bcc_emails)
  const candidates = [
    ...saOps, ...clientRecipients, ...clientCc, ...clientBcc,
    ...(detachmentEmail ? [detachmentEmail] : []),
    ...savedManualTo, ...savedManualCc, ...savedManualBcc,
  ]
  const { addresses: bounced, failed: bounceCheckFailed } = await getKnownBouncedLookup(candidates)

  return { to, detachmentEmail, clientRecipients, clientCc, clientBcc, saOps, invalid, bounced, ...(bounceCheckFailed ? { bounceCheckFailed } : {}) }
}

/** What the compose surfaces render in the "Preview email" dialog. */
export type IncidentEmailPreviewData = {
  subject: string
  /** The real email body, byte-for-byte what Resend would be handed. */
  html: string
  to: string[]
  cc: string[]
  bcc: string[]
  /** True when `to` is empty — the server's EMPTY-TO GUARD would abort this
   *  send. The body still renders, so the layout can be checked regardless. */
  wouldBeSkipped: boolean
  /** True when the real send WOULD mint a fresh public client link that this
   *  preview deliberately did not create, so the dialog can say the button is
   *  missing here but present in the sent copy. */
  shareLinkWouldMint: boolean
  /** Label for the dialog header, e.g. "INC-2026-078 · Store 149 EDSA". */
  incidentLabel: string
}

/**
 * Render the incident email EXACTLY as the send path would, without sending.
 *
 * Deliberately reuses `CI_EMAIL_SELECT_FIELDS`, `assembleIncidentRecipients`,
 * `buildIncidentEmailSubject` and `buildIncidentEmailHtml` — the same four
 * pieces `dispatchIncidentEmail` uses — so the preview and the real send can
 * never disagree about the recipients, the subject shape or the markup. If you
 * find yourself re-implementing any of them here, that is the bug.
 *
 * `toRaw` / `ccRaw` / `bccRaw` / `groups` mirror whatever is currently typed
 * and toggled in the calling form, so the preview tracks the compose state
 * rather than the saved defaults.
 *
 * ⚠️ Resolves the share link with `mintIfMissing: false` (same rule as the
 * Settings test copy): a preview must never leave a real public client token
 * behind. `shareLinkWouldMint` reports the difference instead of faking it.
 *
 * Read-only — no send, no snapshot, no status change, no audit row.
 */
export async function getIncidentEmailPreview(
  incidentId: string,
  opts?: { toRaw?: string; ccRaw?: string; bccRaw?: string; groups?: RecipientPrefs },
): Promise<{ ok?: true; data?: IncidentEmailPreviewData; error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not signed in.' }
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return { error: 'Admin access required.' }
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { error: view.error }

  const { data: incRow, error: incError } = await withSiteContacts(await supabase
    .from('sa_critical_incidents')
    .select(CI_EMAIL_SELECT_FIELDS)
    .eq('id', incidentId)
    .is('deleted_at', null)
    .maybeSingle())
  if (incError) return { error: RECIPIENTS_UNREAD }
  if (!incRow) return { error: 'Incident not found.' }
  const inc = incRow as unknown as IncidentEmailFields & { id: string; submitted_by: string | null }

  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap([inc.submitted_by]),
    configuredAlwaysToEmails(supabase),
  ])

  const clientEmails = resolveCiRecipients({
    site: inc.detachments?.client_email_recipients,
    client: inc.detachments?.clients?.client_email_recipients,
  })
  const clientCcEmails = normalizeClientList(inc.detachments?.clients?.client_email_cc)
  const clientBccEmails = normalizeClientList(inc.detachments?.clients?.client_email_bcc)

  const { to, cc, bcc } = assembleIncidentRecipients({
    submitterEmail: inc.submitted_by ? emailMap.get(inc.submitted_by) : null,
    alwaysToEmails,
    clientEmails,
    clientCcEmails,
    clientBccEmails,
    detachmentEmail: inc.detachments?.email,
    toRaw: opts?.toRaw,
    ccRaw: opts?.ccRaw,
    bccRaw: opts?.bccRaw,
    groups: opts?.groups,
  })

  // Mirrors dispatchIncidentEmail's rule: a public link rides along only when a
  // client-side address is actually on the email. Reuse-only here.
  const allClientEmails = [...clientEmails, ...clientCcEmails, ...clientBccEmails]
  const clientOnEmail = hasClientAudience(allClientEmails, to, cc, bcc)
  const shareLink = clientOnEmail
    ? await ensureCiShareLinkForEmail(incidentId, null, { mintIfMissing: false })
    : null

  const reportUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'}${LIST_PATH}/${incidentId}`

  const media = await incidentEmailMediaForPreview(inc)

  return {
    ok: true,
    data: {
      subject: buildIncidentEmailSubject({
        riskCategory: inc.risk_category,
        locationName: inc.detachments?.name ?? null,
        incidentDate: inc.incident_date,
      }),
      html: buildIncidentEmailHtml({
        riskCategory: inc.risk_category,
        incidentDate: inc.incident_date,
        reportedAt: inc.created_at,
        resolvedAt: inc.resolved_at,
        locationName: inc.detachments?.name ?? null,
        saName: inc.security_assistants?.full_name ?? null,
        ...incidentEmailBodyFields(inc),
        reportUrl,
        ...media,
        staffOnly: !clientOnEmail,
        shareUrl: shareLink?.url ?? null,
        shareExpiresAt: shareLink?.expiresAt ?? null,
      }),
      to, cc, bcc,
      wouldBeSkipped: to.length === 0,
      shareLinkWouldMint: clientOnEmail && !shareLink,
      incidentLabel: [inc.incident_type, inc.detachments?.name].filter(Boolean).join(' · ')
        || 'Critical incident',
    },
  }
}

/**
 * Per-address delivery status for an incident's LAST send, from
 * email_delivery_events. Keyed by the snapshot messageId; pre-PR4 sends fall
 * back to the incident's latest sent email_send_log row. Returns null when
 * there is nothing to show — callers render the plain address list (spec §4:
 * absence of data must never imply non-delivery). Admin-gated, and gated on the
 * `reports-sa` section view like the page it is read from.
 */
export async function getIncidentDeliveryStatus(incidentId: string): Promise<Record<string, {
  status: 'sent' | 'delayed' | 'delivered' | 'bounced' | 'complained' | 'failed'
  occurredAt: string
  bounceMessage?: string
}> | null> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return null
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return null

  const { data: incident, error: incidentErr } = await supabase
    .from('sa_critical_incidents')
    .select('last_email_recipients')
    .eq('id', incidentId)
    .is('deleted_at', null)
    .maybeSingle<{ last_email_recipients: { messageId?: string } | null }>()
  // Advisory read: degrade to "nothing to show", but say why — an outage must not look like a
  // quiet incident.
  if (incidentErr) {
    console.error('[ci-delivery] incident read failed', { id: incidentId, error: incidentErr })
    return null
  }
  // A trashed (or invisible) incident must not fall through to the service-role
  // email_send_log lookup below.
  if (!incident) return null
  let messageId = incident.last_email_recipients?.messageId ?? null

  if (!messageId) {
    // Pre-PR4 send: latest accepted send logged for this incident.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: logRow } = await admin
      .from('email_send_log')
      .select('provider_message_id')
      .eq('resource_type', 'sa_critical_incident')
      .eq('resource_id', incidentId)
      .eq('status', 'sent')
      .not('provider_message_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    messageId = logRow?.provider_message_id ?? null
  }
  if (!messageId) return null

  const byMessage = await getDeliveryForMessages([messageId])
  const rollup = byMessage.get(messageId)
  if (!rollup || rollup.size === 0) return null
  return Object.fromEntries(rollup)
}

/** Cap for BOTH per-variant display lists — `detachments` (names, for the
 *  "which sites is this address coming from?" tooltip) and `clientIds` (for
 *  fix links) — because a variant can span many sites and the payload is
 *  per-variant. The two are NOT symmetric: `detachments` has `siteCount` as
 *  an uncapped true-count companion, so the UI can honestly say "+N more
 *  sites" once the cap is hit; `clientIds` has no such companion, so past
 *  the cap it is deliberately non-authoritative. Fine for the only consumer
 *  today (`ownerLinkForAddress` only ever reads `clientIds[0]`) — don't
 *  treat it as a complete list without adding that companion first. */
const PREVIEW_DETACHMENTS_PER_VARIANT = 6

/**
 * Resolve the ACTUAL recipients behind a bulk "Review & email" / "Resend
 * email" selection, so the admin can read the addresses before sending rather
 * than reconstruct them from the audit log afterwards.
 *
 * A bulk send is N separate emails, each folded against its own incident's
 * client / site / reporting-SA addresses, so there is no single list to
 * return. Instead the selection is collapsed into *variants*: the distinct
 * resolved address sets, with a count of the incidents sharing each. Incidents
 * on the same detachment filed by the same SA collapse into one variant, which
 * is the common case and keeps a 200-incident selection small on the wire.
 * `lib/reports/bulk-recipient-preview.ts` folds them for display.
 *
 * Addresses ARE returned, including the standing BCC list. This supersedes an
 * earlier presence-only version that withheld them: the per-incident send
 * modal (`RecipientGroupToggles`) already shows every group's addresses to the
 * same admin audience, and the concealment that matters for a BCC list is from
 * the OTHER RECIPIENTS of the email — which `FIXED_CHANNEL` enforces on the
 * send — not from the admin who is about to send it. Withholding them here
 * only ever hid a misconfiguration until after ~200 emails had gone out. The
 * action stays admin-gated; nothing below the admin tier can call it.
 *
 * Chunking: the calling page caps its incident list at 200 rows
 * (`page.tsx`'s `.limit(200)` — the same ceiling `REASSIGN_CAP` protects
 * elsewhere in this file), so a selection can realistically land well past
 * the ~100-UUID `.in()` URL-truncation trap documented in CLAUDE.md. This
 * chunks the id list rather than assuming the selection stays small. It uses
 * `selectAllInChunks`, NOT `selectInChunks`: `selectInChunks` swallows a
 * failed chunk's rows, and a silently-dropped chunk here would read as "these
 * incidents have no recipients" for incidents this call simply failed to
 * check — a confident wrong answer, worse than surfacing the failure to the
 * caller (who then shows the lookup as failed rather than as empty).
 */
export async function getBulkCiRecipientPreview(ids: string[]): Promise<{
  ok?: true
  data?: BulkRecipientPreviewData
  error?: string
}> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return { error: 'Admin access required.' }
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { error: view.error }

  const uniqueIds = [...new Set(ids)].filter(Boolean)
  if (uniqueIds.length === 0) {
    return { ok: true, data: { totalChecked: 0, variants: [], invalid: [], bounced: [] } }
  }
  // Same cap the email send enforces (the dialog never asks above it): a hand-made call with
  // thousands of ids must not fan out into thousands of reads and a huge address fold.
  if (uniqueIds.length > CI_BULK_EMAIL_CAP) return { error: tooManySelected(uniqueIds.length, CI_BULK_EMAIL_CAP, true) }

  try {
    const read = await selectAllInChunks<{
      id: string
      submitted_by: string | null
      detachment_id: string | null
      detachments: {
        name: string | null
        email: string | null
        client_email_recipients: string[] | null
        client_id: string | null
        clients: {
          client_email_recipients: string[] | null
          client_email_cc: string[] | null
          client_email_bcc: string[] | null
        } | null
      } | null
    }>(
      uniqueIds,
      (chunk) => supabase
        .from('sa_critical_incidents')
        .select(CI_RECIPIENT_PREVIEW_SELECT_FIELDS)
        .in('id', chunk)
        .is('deleted_at', null),
    )
    const { data: rows, error: contactsError } = await withSiteContacts({ data: read, error: null })
    if (contactsError) return { error: RECIPIENTS_UNREAD }

    const [emailMap, alwaysToEmails, { data: notifSettings }] = await Promise.all([
      submitterEmailMap(rows.map((r) => r.submitted_by)),
      configuredAlwaysToEmails(supabase),
      supabase
        .from('notification_settings')
        .select('emails, cc_emails, bcc_emails')
        .eq('type', 'critical_incident')
        .maybeSingle<{ emails: string | null; cc_emails: string | null; bcc_emails: string | null }>(),
    ])

    // Addresses on file that the send's format check drops, tallied by
    // (group, address) so one bad client record doesn't read as N problems.
    const invalidCounts = new Map<string, {
      key: AutoGroupKey; email: string; count: number
      clientId?: string | null; detachmentId?: string | null
    }>()
    const variantMap = new Map<string, BulkRecipientVariant>()
    // Distinct site ids seen per variant signature, uncapped — backs
    // `siteCount` (the true count) while `variant.detachments` stays capped
    // to PREVIEW_DETACHMENTS_PER_VARIANT for the named tooltip list.
    const variantSites = new Map<string, Set<string>>()

    for (const row of rows) {
      const invalidHere: { key: AutoGroupKey; email: string }[] = []
      const keep = (key: AutoGroupKey, e: string | null | undefined): boolean => {
        if (!e) return false
        if (isLikelyValidEmail(e)) return true
        invalidHere.push({ key, email: e })
        return false
      }
      const det = row.detachments
      const groups: Record<AutoGroupKey, string[]> = {
        sa_ops: [
          ...(row.submitted_by ? [emailMap.get(row.submitted_by)] : []),
          ...alwaysToEmails,
        ].filter((e) => keep('sa_ops', e)) as string[],
        client_recipients: resolveCiRecipients({
          site: det?.client_email_recipients,
          client: det?.clients?.client_email_recipients,
        }).filter((e) => keep('client_recipients', e)),
        client_cc: normalizeClientList(det?.clients?.client_email_cc).filter((e) => keep('client_cc', e)),
        client_bcc: normalizeClientList(det?.clients?.client_email_bcc).filter((e) => keep('client_bcc', e)),
        detachment_email: det?.email && keep('detachment_email', det.email) ? [det.email] : [],
      }

      for (const iv of invalidHere) {
        const k = `${iv.key}|${iv.email.toLowerCase()}`
        const hit = invalidCounts.get(k)
        // First-wins owner attribution: only the first occurrence of a given
        // (group, address) records clientId/detachmentId; later occurrences
        // just bump count. Placeholder junk ("n/a", "-", "TBD") is exactly
        // what the format check flags and exactly the kind that repeats
        // across DIFFERENT client records, so `count` honestly reports total
        // incident impact while the fix link resolves only one of possibly
        // several sources. Defensible simplification, not a bug.
        if (hit) hit.count += 1
        else invalidCounts.set(k, { ...iv, count: 1, clientId: det?.client_id ?? null, detachmentId: row.detachment_id ?? null })
      }

      // Two incidents share a variant only when every group matches exactly —
      // same key, same addresses, same order (the resolvers are deterministic,
      // so equal inputs always serialize equally).
      const signature = AUTO_GROUP_KEYS.map((k) => `${k}:${groups[k].join(',')}`).join('|')
      const existing = variantMap.get(signature)
      const detId = row.detachment_id ?? null
      const detName = det?.name ?? null
      const clientId = det?.client_id ?? null
      if (existing) {
        existing.count += 1
        // siteCount tracks DISTINCT sites uncapped; the named list stays capped.
        // `variantMap` and `variantSites` are always written together below,
        // so `existing` implies a `variantSites` entry for this signature —
        // but that's an implicit invariant nothing enforces. A future edit
        // (an early `continue`, a branch pulled into a helper, a changed key
        // derivation) could desync them silently at write time and throw
        // here at read time, which the outer try/catch would flatten into a
        // generic "Failed to resolve the recipients" with no hint why. Fall
        // back to a fresh Set instead, so a desync degrades (this signature's
        // siteCount under-counts) rather than crashing the whole preview.
        const known = variantSites.get(signature) ?? new Set<string>()
        variantSites.set(signature, known)
        if (detId && !known.has(detId)) {
          known.add(detId)
          existing.siteCount = known.size
          if (detName && existing.detachments.length < PREVIEW_DETACHMENTS_PER_VARIANT) {
            existing.detachments.push({ id: detId, name: detName })
          }
        }
        if (clientId && existing.clientIds.length < PREVIEW_DETACHMENTS_PER_VARIANT
            && !existing.clientIds.includes(clientId)) {
          existing.clientIds.push(clientId)
        }
      } else {
        variantSites.set(signature, new Set(detId ? [detId] : []))
        variantMap.set(signature, {
          count: 1,
          detachments: detId && detName ? [{ id: detId, name: detName }] : [],
          siteCount: detId ? 1 : 0,
          clientIds: clientId ? [clientId] : [],
          groups,
        })
      }
    }

    const variants = [...variantMap.values()].sort((a, b) => b.count - a.count)

    // Compose-time bounce warnings, same rule as the per-incident modal: every
    // address the dialog will DISPLAY at load — the auto groups plus the saved
    // manual To/CC/BCC prefills. Addresses typed into the boxes just now are
    // deliberately not covered (same stated limitation as the single send).
    const candidates = [
      ...variants.flatMap((v) => AUTO_GROUP_KEYS.flatMap((k) => v.groups[k])),
      ...parseEmailList(notifSettings?.emails),
      ...parseEmailList(notifSettings?.cc_emails),
      ...parseEmailList(notifSettings?.bcc_emails),
    ]
    const { addresses: bounced, failed: bounceCheckFailed } = await getKnownBouncedLookup(candidates)

    return {
      ok: true,
      data: { totalChecked: rows.length, variants, invalid: [...invalidCounts.values()], bounced, ...(bounceCheckFailed ? { bounceCheckFailed } : {}) },
    }
  } catch (e) {
    const err = e as { message?: string }
    return { error: err?.message ?? 'Failed to resolve the recipients for this selection.' }
  }
}

/** Settings → Messaging "Send test": exercises the REAL Critical Incident
 *  recipient fold (reporting SA + always-notify + client recipients + site
 *  email) against the most recent incident, but DELIVERS only to the current
 *  admin. The would-be To/CC/BCC is baked into the email body + returned for the
 *  toast. No last_emailed_* stamp, no email_sent audit — this is a diagnostic
 *  (kind incident.test_copy, bypasses the email pause). */
export async function sendCiSettingsTestEmail(): Promise<{
  ok?: true
  sentTo?: string
  wouldTo?: string[]
  wouldCc?: string[]
  wouldBcc?: string[]
  incidentLabel?: string
  error?: string
}> {
  const actionStartedMs = Date.now()
  try {
    const editGate = await requireSettingsEditAction()
    if (!editGate.ok) return { error: editGate.error }
    if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true')
      return { error: 'Email notifications are disabled (EMAIL_NOTIFICATIONS_ENABLED is off).' }
    if (!process.env.RESEND_API_KEY)
      return { error: 'Email provider not configured (RESEND_API_KEY missing).' }

    const { userId } = await getAdminContext()
    const own = await readOwnProfileEmail(userId)
    if ('failed' in own) return { error: "Couldn't read your email address. Nothing was sent. Try again." }
    const adminEmail = own.email
    if (!adminEmail) return { error: 'Your account has no email address on file.' }

    const supabase = await createClient()
    // Same field set dispatchIncidentEmail renders from (IncidentEmailFields + id + submitted_by).
    // security_assistants embed matches the resend/bulk paths (FK-hinted alias over `employees`).
    const { data: incRow, error: incError } = await withSiteContacts(await supabase
      .from('sa_critical_incidents')
      .select(CI_EMAIL_SELECT_FIELDS)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle())
    if (incError) return { error: RECIPIENTS_UNREAD_NOT_SENT }
    if (!incRow) {
      return { error: 'No critical incidents on file to base the test on. File one first, or use the per-site deliverability test in Detachment Data Completeness.' }
    }
    const inc = incRow as unknown as IncidentEmailFields & { id: string; submitted_by: string | null }

    const [emailMap, alwaysToEmails] = await Promise.all([
      submitterEmailMap([inc.submitted_by]),
      configuredAlwaysToEmails(supabase),
    ])
    const clientEmails = resolveCiRecipients({
      site: inc.detachments?.client_email_recipients,
      client: inc.detachments?.clients?.client_email_recipients,
    })
    // The REAL fold, default group prefs — identical logic to a real send.
    const { to, cc, bcc } = assembleIncidentRecipients({
      submitterEmail: inc.submitted_by ? emailMap.get(inc.submitted_by) : null,
      alwaysToEmails,
      clientEmails,
      clientCcEmails: normalizeClientList(inc.detachments?.clients?.client_email_cc),
      clientBccEmails: normalizeClientList(inc.detachments?.clients?.client_email_bcc),
      detachmentEmail: inc.detachments?.email,
    })

    const summaryText =
      `THIS IS A TEST COPY delivered only to you (${adminEmail}). ` +
      `A real send for this incident would go To: ${to.length ? to.join(', ') : '(nobody — empty To!)'}` +
      `${cc.length ? `; CC: ${cc.join(', ')}` : ''}` +
      `${bcc.length ? `; BCC: ${bcc.join(', ')}` : ''}.`
    const reportUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'}${LIST_PATH}/${inc.id}`
    const testShareLink = await ensureCiShareLinkForEmail(inc.id, null, { mintIfMissing: false })
    const notAfter = ciEmailActionNotAfter(actionStartedMs)
    const { media, attachments } = await incidentEmailMediaForSend(inc, { notAfter })

    const sendResult = await sendIncidentEmail({
      recipientEmails: [adminEmail],
      ccEmails: [],
      bccEmails: [],
      riskCategory: `[TEST] ${inc.risk_category}`,
      incidentDate: inc.incident_date,
      reportedAt: inc.created_at,
      resolvedAt: inc.resolved_at,
      ...media,
      attachments,
      // As the real send would address it, so the copy words its links the same way.
      staffOnly: !hasClientAudience([...clientEmails, ...normalizeClientList(inc.detachments?.clients?.client_email_cc), ...normalizeClientList(inc.detachments?.clients?.client_email_bcc)], to, cc, bcc),
      notAfter,
      // Reuse-only: a diagnostic send shows the share button if this incident
      // already has a live link, but never mints a real public token.
      shareUrl: testShareLink?.url ?? null,
      shareExpiresAt: testShareLink?.expiresAt ?? null,
      // [TEST]-mark the location too (house style: lib/detachments/test-incident-email.ts)
      // so the subject + Location row can't read as a real incident at a real site.
      locationName: inc.detachments?.name ? `[TEST] ${inc.detachments.name}` : null,
      saName: inc.security_assistants?.full_name ?? null,
      ...incidentEmailBodyFields(inc),
      summaryText,
      reportUrl,
      incidentId: inc.id,
      kind: 'incident.test_copy',
      ignorePause: true,
    })
    if (!sendResult.ok) return { error: sendResult.error ?? 'Email delivery failed' }

    await logAuditEvent({
      action: AUDIT_ACTIONS.critical_incident.email_test,
      resourceType: 'sa_critical_incident',
      resourceId: inc.id,
      metadata: { to: adminEmail, wouldTo: to, wouldCc: cc, wouldBcc: bcc },
    }).catch(() => {})

    return {
      ok: true,
      sentTo: adminEmail,
      wouldTo: to,
      wouldCc: cc,
      wouldBcc: bcc,
      incidentLabel: `${inc.risk_category}${inc.detachments?.name ? ` @ ${inc.detachments.name}` : ''} (${inc.incident_date})`,
    }
  } catch (e) {
    const err = e as { digest?: string; message?: string }
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: err?.message ?? 'Test send failed' }
  }
}

// authz-ok: self-scoped filer, cross-site target is INTENTIONAL — sa_id /
// submitted_by are derived server-side from the caller's own user.id and are
// never client-supplied. detachment_id IS client-supplied and deliberately NOT
// scope-checked: replaying a getAccessibleDetachmentIds intersection against
// production showed it would reject 100% of sa_inspections_det (35/35) and 40%
// of sa_other_activities (264/663). Five ACTIVE SAs filed those inspections,
// each supervising 11-20 sites, with ZERO overlap between the sites they
// supervise and the sites they inspect; three candidate scope relations
// (detachment_supervisors, sa_store_assignments->store, same-client) all give
// zero matches. Roving cross-site inspection is the workflow, not abuse.
// Restricting it is an ops policy change — it needs a site picker limited to
// the SA's own sites plus an assignment backfill, not a silent server-side
// rejection on a field phone. Measured 2026-08-17; re-measure before revisiting.
export async function submitSACriticalIncident(
  _prevState: { error?: string; code?: string; retryAfter?: number },
  formData: FormData
): Promise<{ error?: string; code?: string; retryAfter?: number }> {
  const supabase = await createClient()
  // Local JWT verification (requireUser) instead of a supabase.auth.getUser()
  // network round-trip — a role-gated field submission, exactly the class
  // lib/auth.ts documents as safe for local verification (only account edits /
  // impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null

  // Employee lookup + idempotency probe are independent reads — one parallel
  // round-trip instead of two sequential ones (SAs submit from field phones;
  // every serial ~40ms Supabase hop is felt). A queued/replayed submit carries
  // a client-minted UUID; if we already filed it, redirect to success NOW.
  // The gate is the one checkFilingGrammar consults (lib/reports/filing-gates.ts):
  // the old inline lookup + "No employee record" check moved there with the same
  // result and message; it also re-calls createClient/requireUser (cheap, cached
  // claims — it cannot redirect after the requireUser above). Both reads still
  // start together, and the probe RESULT is checked first, so a replay wins over
  // a gate denial (P2-8). Denial order is unchanged: replay -> eligibility -> rate limit.
  const [existing, g] = await Promise.all([
    clientSubmissionId
      ? supabase
          .from('sa_critical_incidents').select('id').eq('client_submission_id', clientSubmissionId).maybeSingle()
          .then((r: { data: { id: string } | null }) => r.data)
      : Promise.resolve(null),
    gateCiFiling(),
  ])
  // A failed profile read is retryable: hand retryAfter back (before the replay short-circuit, like the SP inspection
  // actions) so the offline replay handler keeps the queued report instead of failing it for good.
  if (!g.ok && g.reason === 'unverified') return { error: g.error, retryAfter: g.retryAfter }
  if (existing) {
    revalidatePath(LIST_PATH)
    redirect(`${LIST_PATH}?flash=critical_incident_submitted`)
  }
  if (!g.ok) return { error: g.error }
  const sa = { id: g.employeeId }

  // Rate limit: 30/hr per SA, sharing the incident-report bucket with guard UIRs
  // — a Critical Incident is the SA-side equivalent of a UIR, filed by the same
  // people about the same kind of event, so one shared cap is the honest model.
  // Registered as the 'sa-critical-incident' offline replay handler
  // (lib/offline/register-handlers.ts). Gated after the idempotency
  // short-circuit so a replay stays a free no-op. NOTE: this gates the FIELD
  // submission only — the admin-side email/bulk/reassign exports further down
  // this file are low-volume admin one-offs and are deliberately left ungated.
  const limit = await gate('uir_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    // code + retryAfter: the offline replay keeps a rate-limited report queued and holds the rest of its backlog (#304); the form shows only `error`.
    const refused = rateLimitError(limit, 'uir_submit')
    return { error: refused.message, code: refused.error, retryAfter: refused.retryAfter }
  }

  // Photos: browser-direct eager upload — URLs arrive as JSON in `photo_urls`.
  let photoUrls: string[] = []
  const photoUrlsJson = formData.get('photo_urls') as string | null
  if (photoUrlsJson) {
    try { const arr = JSON.parse(photoUrlsJson); if (Array.isArray(arr)) photoUrls = arr.filter((s) => typeof s === 'string') } catch { /* fall through */ }
  }

  // CCTV request form: browser-direct eager upload — URL arrives in `cctv_form_url`.
  const cctvFormUrl: string | null = (formData.get('cctv_form_url') as string)?.trim() || null

  // Videos: browser-direct only (server-action body cap is 4.5 MB; videos
  // routinely exceed that). Form serializes the resulting paths as JSON.
  let videoUrls: string[] = []
  const videoUrlsJson = formData.get('video_urls') as string | null
  if (videoUrlsJson) {
    try { const arr = JSON.parse(videoUrlsJson); if (Array.isArray(arr)) videoUrls = arr.filter((s) => typeof s === 'string') } catch { /* fall through */ }
  }

  if (addsForeignFile(photoUrls, 'photos', 'incidents', user.id)
    || addsForeignFile([cctvFormUrl], 'photos', 'incidents/cctv', user.id)
    || addsForeignFile(videoUrls, 'videos', 'incidents/video', user.id)) return { error: CI_FILE_REFUSED }

  // Required at filing (spec §8): whole minutes, at least 1. Payroll reads this.
  const timeSpentRaw = ((formData.get('time_spent_mins') as string) ?? '').trim()
  const timeSpentMins =
    timeSpentRaw !== '' && Number.isFinite(Number(timeSpentRaw)) && Number(timeSpentRaw) >= 1
      ? Math.round(Number(timeSpentRaw))
      : null
  if (timeSpentMins === null) {
    return { error: 'Enter the minutes you spent responding (at least 1).' }
  }

  // The form posts a PHT wall-clock ("YYYY-MM-DDTHH:mm"). Anchor it to +08:00
  // here — an unlabelled value lands in the timestamptz column as UTC, i.e. 8h
  // late. Idempotent, so a value that already names its zone passes through.
  const incidentDate = phtLocalToIso(formData.get('incident_date') as string)
  if (!incidentDate) return { error: 'Incident date and time are required.' }

  const insertRow = {
    sa_id: sa.id,
    submitted_by: user.id,
    assigned_to: user.id,
    assigned_at: new Date().toISOString(),
    assigned_by: null,
    client_submission_id: clientSubmissionId,
    detachment_id: (formData.get('detachment_id') as string) || null,
    risk_category: formData.get('risk_category') as string,
    incident_type: (formData.get('incident_type') as string) || null,
    incident_date: incidentDate,
    who_text: (formData.get('who_text') as string) || null,
    what_text: (formData.get('what_text') as string) || null,
    when_text: (formData.get('when_text') as string) || null,
    where_text: (formData.get('where_text') as string) || null,
    why_text: (formData.get('why_text') as string) || null,
    how_text: (formData.get('how_text') as string) || null,
    investigation_result: (formData.get('investigation_result') as string) || null,
    actions_taken: (formData.get('actions_taken') as string) || null,
    recommendation: (formData.get('recommendation') as string) || null,
    agency_notified: false,
    guard_controllable: false,
    criticality_rating: formData.get('criticality_rating') ? Number(formData.get('criticality_rating')) : null,
    agency_rating: formData.get('agency_rating') ? Number(formData.get('agency_rating')) : null,
    guard_rating: formData.get('guard_rating') ? Number(formData.get('guard_rating')) : null,
    cctv_requested: formData.get('cctv_requested') === 'true',
    cctv_given_to_police: formData.get('cctv_given_to_police') === 'true',
    cctv_form_url: cctvFormUrl,
    photo_urls: photoUrls,
    video_urls: videoUrls,
    latitude: formData.get('latitude') ? Number(formData.get('latitude')) : null,
    longitude: formData.get('longitude') ? Number(formData.get('longitude')) : null,
    time_spent_mins: timeSpentMins,
  }

  // The new row's id is only needed to record a filing-time grammar check, so
  // RETURNING is requested only when the grammar token is present — requests
  // without it make the exact same single INSERT as before.
  const wantsId = Boolean(formData.get('__grammar_token'))
  const insertQuery = supabase.from('sa_critical_incidents').insert(insertRow as never)
  const { data: inserted, error: insertErr } = wantsId
    ? await insertQuery.select('id').single()
    : await insertQuery

  if (insertErr) {
    if (isDuplicateClientSubmission(insertErr)) {
      revalidatePath(LIST_PATH)
      redirect(`${LIST_PATH}?flash=critical_incident_submitted`)
    }
    return { error: retiredRefMessage(insertErr) ?? insertErr.message }
  }

  // Filing-time AI grammar provenance (spec §17.5.3). A complete no-op when
  // the hidden grammar fields are absent (build never runs). Best-effort:
  // never throws, never changes the redirect. A create's narrative_rev is
  // always 0 (control_narrative_rev forces it on INSERT). `saved` is read
  // from the payload this action just wrote, never from the client's claim.
  await recordFilingFromForm(formData, {
    kind: 'ci', surface: 'ci-submit', actor: user.id,
    build: () => {
      const saved: Record<string, string | null> = {}
      for (const field of CI_NARRATIVE_FIELDS) saved[field] = (insertRow as Record<string, unknown>)[field] as string | null
      return { target: { reportId: (inserted as { id: string }).id, narrativeRev: 0 }, saved }
    },
  })

  revalidatePath(LIST_PATH)
  redirect(`${LIST_PATH}?flash=critical_incident_submitted`)
}


export async function updateSACriticalIncident(
  id: string,
  _prevState: NarrativeSaveResult,
  formData: FormData
): Promise<NarrativeSaveResult> {
  // Role (isAdminRole / submitter / assignee) + classification
  // (requireSectionEdit 'reports-sa') — see lib/reports/edit-gates.ts.
  const g = await assertCanEditCi(id)
  if (!g.ok) return { error: g.error }
  const ex = g.row
  const user = { id: g.userId }

  const np = buildNarrativePatch(formData, CI_NARRATIVE_FIELDS)
  if (!np.ok) return { error: np.error }

  const supabase = await createClient()

  // Photos: prefer client-uploaded URLs (EagerUploader), else legacy File upload.
  const directPhotoUrls = (() => { try { return JSON.parse((formData.get('photo_urls') as string) || '[]') as string[] } catch { return [] } })()
  let newPhotoUrls: string[] = directPhotoUrls.filter(Boolean)
  if (newPhotoUrls.length === 0) {
    const photoFiles = formData.getAll('photos') as File[]
    for (const photo of photoFiles) {
      if (!photo || photo.size === 0) continue
      const ext = safeExtension(photo, 'jpg')
      const path = `incidents/${user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
      const { error: uploadErr } = await supabase.storage
        .from('photos').upload(path, photo, { contentType: photo.type })
      if (uploadErr) return { error: `Photo upload failed: ${uploadErr.message}` }
      newPhotoUrls.push(mediaPath({ bucket: 'photos', key: path }))
    }
  }

  // CCTV: prefer client URL, else legacy File upload.
  let cctvFormUrl: string | null = (formData.get('cctv_form_url') as string)?.trim() || null
  if (!cctvFormUrl) {
    const cctvFile = formData.get('cctv_form') as File | null
    cctvFormUrl = ex.cctv_form_url
    if (cctvFile && cctvFile.size > 0) {
      const ext = safeExtension(cctvFile, 'pdf')
      const path = `incidents/cctv/${user.id}/${Date.now()}.${ext}`
      const { error: cctvErr } = await supabase.storage.from('photos').upload(path, cctvFile, { contentType: cctvFile.type })
      if (!cctvErr) cctvFormUrl = mediaPath({ bucket: 'photos', key: path })
    }
  }

  // Videos: edit-mode adds via browser-direct upload (paths arrive as
  // JSON in `video_urls`); concatenated onto whatever was already saved.
  let newVideoUrls: string[] = []
  const videoUrlsJson = formData.get('video_urls') as string | null
  if (videoUrlsJson) {
    try { const arr = JSON.parse(videoUrlsJson); if (Array.isArray(arr)) newVideoUrls = arr.filter((s) => typeof s === 'string') } catch { /* fall through */ }
  }

  if (addsForeignFile(newPhotoUrls, 'photos', 'incidents', user.id, ex.photo_urls)
    || addsForeignFile([cctvFormUrl], 'photos', 'incidents/cctv', user.id, [ex.cctv_form_url])
    || addsForeignFile(newVideoUrls, 'videos', 'incidents/video', user.id, ex.video_urls ?? [])) return { error: CI_FILE_REFUSED }

  const photoUrls = [...ex.photo_urls, ...newPhotoUrls]
  const videoUrls = [...(ex.video_urls ?? []), ...newVideoUrls]

  const timeSpentRaw = ((formData.get('time_spent_mins') as string) ?? '').trim()
  const timeSpentMins =
    timeSpentRaw !== '' && Number.isFinite(Number(timeSpentRaw)) && Number(timeSpentRaw) >= 0
      ? Math.round(Number(timeSpentRaw))
      : null

  // PHT wall-clock → instant (see the create path above).
  const incidentDate = phtLocalToIso(formData.get('incident_date') as string)
  if (!incidentDate) return { error: 'Incident date and time are required.' }

  // CCTV step dates (admin edit form). Present only when the matching flag is
  // on; empty = "date unknown" (null). phtLocalToIso is idempotent, so a value
  // that already names its zone passes through. The trigger fills a null stamp
  // on a false→true flip and keeps a typed one.
  const stampFrom = (name: string): string | null | undefined => {
    if (!formData.has(name)) return undefined
    const raw = ((formData.get(name) as string) ?? '').trim()
    return raw ? phtLocalToIso(raw) : null
  }
  const cctvRequestedAt = stampFrom('cctv_requested_at')
  const cctvFormUploadedAt = stampFrom('cctv_form_uploaded_at')
  const cctvGivenAt = stampFrom('cctv_given_at')

  const patch = {
    detachment_id:     (formData.get('detachment_id') as string) || null,
    risk_category:     formData.get('risk_category') as string,
    incident_type:     (formData.get('incident_type') as string) || null,
    incident_date:     incidentDate,
    // Narrative columns: only the ones the user changed (spec §5.2).
    ...np.changed,
    criticality_rating: formData.get('criticality_rating') ? Number(formData.get('criticality_rating')) : null,
    agency_rating:      formData.get('agency_rating') ? Number(formData.get('agency_rating')) : null,
    guard_rating:       formData.get('guard_rating') ? Number(formData.get('guard_rating')) : null,
    cctv_requested:     formData.get('cctv_requested') !== null,
    cctv_given_to_police: formData.get('cctv_given_to_police') !== null,
    cctv_form_url:     cctvFormUrl,
    ...(cctvRequestedAt !== undefined ? { cctv_requested_at: cctvRequestedAt } : {}),
    ...(cctvFormUploadedAt !== undefined ? { cctv_form_uploaded_at: cctvFormUploadedAt } : {}),
    ...(cctvGivenAt !== undefined ? { cctv_given_at: cctvGivenAt } : {}),
    photo_urls:        photoUrls,
    video_urls:        videoUrls,
    time_spent_mins:   timeSpentMins,
  }

  let q = (supabase as any).from('sa_critical_incidents').update(patch as never).eq('id', id).is('deleted_at', null)
  if (np.expectedRev !== null) q = q.eq('narrative_rev', np.expectedRev)
  const { data: updated, error: updateErr } = await q.select(CI_NARRATIVE_SELECT)
  if (updateErr) return { error: retiredRefMessage(updateErr) ?? updateErr.message }
  const row = (updated as Record<string, unknown>[] | null)?.[0]
  if (!row) return { error: await explainZeroRowUpdate(supabase, 'sa_critical_incidents', id, np.expectedRev) }

  revalidatePath(`${LIST_PATH}/${id}`)
  revalidatePath(LIST_PATH)
  return {
    success: true,
    narrativeRev: Number(row.narrative_rev),
    narrative: pickNarrative(row, CI_NARRATIVE_FIELDS),
  }
}

/** Remember the To + CC + BCC lists + group toggles a send was made with — the next send's
 *  defaults (same store for the single review, the resend and the bulk paths). The bulk paths
 *  call it only AFTER a batch is accepted, so a refused batch never overwrites the saved
 *  defaults. Bookkeeping: a failed write is logged and never changes the action's result. */
async function saveRecipientDefaults(
  supabase: Supa, now: string,
  notificationEmails: string | undefined, ccEmails: string | undefined, bccEmails: string | undefined,
  groupPrefs: RecipientPrefs | undefined,
) {
  const { error } = await supabase
    .from('notification_settings')
    .upsert({ type: 'critical_incident', emails: notificationEmails ?? '', cc_emails: ccEmails ?? '', bcc_emails: bccEmails ?? '', recipient_prefs: groupPrefs ?? {}, updated_at: now }, { onConflict: 'type' })
  if (error) console.error('[ci-settings] recipient defaults not saved', { error })
}

const CI_STATUSES: IncidentStatus[] = ['unresolved', 'resolved', 'email_sent']

/** Why a conditional status write matched no row. RLS hides a row it will not
 *  let you write, so "gone" and "no access" can look alike — the re-read tells
 *  them apart from the common case: someone else moved it first. */
async function explainStatusConflict(
  supabase: Supa, id: string, from: IncidentStatus,
  /** The REVIEW CLAIM path only: the claim won nothing yet the row is still `from` (resolved)
   *  — the winner's send failed and rolled it back — so say "someone else handled it", not
   *  "no permission". The plain toggle path keeps the permission refusal on an unchanged row. */
  opts: { claim?: boolean } = {},
): Promise<string> {
  const { data, error } = await supabase.from('sa_critical_incidents').select('status').eq('id', id).is('deleted_at', null).maybeSingle()
  // A failed re-read says nothing about the row — never let it read as "gone".
  if (error) {
    console.error('[ci-status] conflict re-read failed', { id, error })
    return CI_STATUS_RECHECK_FAILED
  }
  if (!data) return 'This incident no longer exists.'
  if ((data as { status: IncidentStatus }).status !== from) return CI_STATUS_CONFLICT
  return opts.claim ? CI_REVIEW_CLAIM_LOST : 'You no longer have permission to change this incident.'
}

/** The answer of ci_claim_email_send for one incident: a token + the sender-side deadline, a refusal, or an RPC failure. */
type EmailSendClaim =
  | { outcome: 'won'; token: string; notAfter: number }
  | { outcome: Exclude<CiClaimOutcome, 'won'> }
  | { outcome: 'error'; error: string }

/**
 * Take the incident's one-send-at-a-time claim (database function ci_claim_email_send) for the status and review generation
 * the caller checked. Every send path (review single + bulk, every resend) takes it BEFORE it sends; the token is held until
 * the caller's last write for that send. The deadline is measured from BEFORE the call, so it is never later than the
 * database's own stamp. Module-private.
 */
async function claimEmailSend(
  supabase: Supa, id: string, expectStatus: string | null, expectReviewId: string | null,
  /** When the calling action started: the send's deadline is the earlier of the claim's and that action's. */
  actionStartedMs: number,
  /** "Resend to the same recipients" only: the last_emailed_at of the recipient snapshot the caller read. A send that finished since
   *  replaced that snapshot, so the claim answers `changed` rather than replaying old recipients. */
  replay?: { lastEmailedAt: string | null },
): Promise<EmailSendClaim> {
  const startedMs = Date.now()
  try {
    const { data, error } = await supabase.rpc('ci_claim_email_send', {
      p_incident_id: id, p_expect_status: expectStatus, p_expect_review_id: expectReviewId,
      ...(replay ? { p_check_last_emailed: true, p_expect_last_emailed_at: replay.lastEmailedAt } : {}),
    })
    if (error) {
      console.error('[ci-email] send claim failed', { id, error })
      return { outcome: 'error', error: userFacingDbError(error, "Couldn't start sending this email — refresh and try again.") }
    }
    const row = (Array.isArray(data) ? data[0] : data) as { outcome?: string; token?: string | null } | null | undefined
    if (row?.outcome === 'won' && row.token) return { outcome: 'won', token: row.token, notAfter: Math.min(ciEmailSendNotAfter(startedMs), ciEmailActionNotAfter(actionStartedMs)) }
    if (row?.outcome === 'in_flight' || row?.outcome === 'changed' || row?.outcome === 'gone' || row?.outcome === 'denied') {
      return { outcome: row.outcome }
    }
    console.error('[ci-email] send claim answered something unexpected', { id })
    return { outcome: 'error', error: CI_STATUS_RECHECK_FAILED }
  } catch (e) {
    console.error('[ci-email] send claim threw', { id, error: e })
    return { outcome: 'error', error: CI_STATUS_RECHECK_FAILED }
  }
}

/** Free the claim (token-fenced in the database). Best-effort: a failure is logged and never changes the action's result, so
 *  a delivered email can never look like a failed send; the lease frees the row if this is lost. Module-private. */
async function releaseEmailSend(supabase: Supa, id: string, token: string): Promise<void> {
  try {
    const { error } = await supabase.rpc('ci_release_email_send', { p_incident_id: id, p_token: token })
    if (error) console.error('[ci-email] send claim not released', { id, error })
  } catch (e) {
    console.error('[ci-email] send claim release threw', { id, error: e })
  }
}

/** The user-facing refusal for a claim that was not won (single actions). */
function emailSendRefusal(c: Exclude<EmailSendClaim, { outcome: 'won' }>): string {
  switch (c.outcome) {
    case 'changed': return CI_STATUS_CONFLICT
    case 'in_flight': return CI_REVIEW_EMAIL_IN_FLIGHT
    case 'gone': return 'This incident no longer exists.'
    case 'denied': return 'You no longer have permission to change this incident.'
    case 'error': return c.error
  }
}

/**
 * The review CLAIM, second half: once the send claim is won, `UPDATE … SET <patch> WHERE id = $id AND status = 'resolved'
 * AND email_send_claim = $token AND deleted_at IS NULL` moves the row to Reviewed & Emailed (the patch carries the new
 * review generation). `won: false` means no row matched (gone, moved on, or hidden by RLS — `explainStatusConflict` tells
 * which); `error` is set only when the query itself failed. Module-private: shared by the single and the bulk review paths.
 */
async function claimReview(
  supabase: Supa, id: string, patch: CiStatusPatch, token: string,
): Promise<{ won: boolean; error?: string }> {
  const { data, error } = await supabase
    .from('sa_critical_incidents').update(patch as never)
    .eq('id', id).eq('status', 'resolved').eq('email_send_claim', token).is('deleted_at', null).select('id')
  if (error) return { won: false, error: error.message }
  return { won: Boolean(data?.length) }
}

/**
 * Undo OUR review after a failed send: put the incident back in Resolved with the
 * review state it had before (`prior`) AND free the send claim, in ONE write.
 * Conditional on the row still being the claim this request made — `status = 'email_sent'`
 * AND `email_send_claim = token` AND `reviewed_at = claimedAt` AND `reviewer_id = reviewerId`
 * (the token alone survives a reopen and a review by a pre-claim deploy: those two tell them apart) — so it can never undo
 * somebody else's later change. A rollback that does not apply frees the claim (token-fenced) so the stranded row can be repaired
 * at once instead of after the lease. The new review_id stays in place (safe either way; do not "restore" it).
 * `reviewer_notes` is deliberately not restored (owner decision
 * 2026-10-07; see buildCiReviewRollbackPatch). `{ error }` means the incident may
 * be stranded in email_sent with no email: it is logged as `[ci-status]` here and
 * the caller words the user-facing copy. Module-private.
 */
async function rollbackReview(
  supabase: Supa, id: string, prior: CiReviewSnapshot, token: string, claimedAt: string, reviewerId: string,
): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await supabase
    .from('sa_critical_incidents')
    .update({ ...buildCiReviewRollbackPatch(prior), email_send_claim: null, email_send_claimed_at: null } as never)
    .eq('id', id).eq('status', 'email_sent').eq('email_send_claim', token).eq('reviewed_at', claimedAt).eq('reviewer_id', reviewerId)
    .select('id')
  if (error || !data?.length) {
    const reason = error?.message ?? 'no row matched'
    console.error('[ci-status] rollback after a failed send did not apply', { id, count: data?.length ?? 0, error })
    await releaseEmailSend(supabase, id, token)
    return { error: reason }
  }
  return { ok: true }
}

export async function updateIncidentStatus(
  id: string,
  _prevState: { error?: string; success?: boolean; wrote?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean; wrote?: boolean }> {
  const actionStartedMs = Date.now()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  const { data: existing } = await supabase
    .from('sa_critical_incidents')
    .select('submitted_by, resolved_at, status, assigned_to, review_status, reviewer_id, reviewed_at, review_id')
    .eq('id', id)
    .is('deleted_at', null)
    .single()
  if (!existing) return { error: 'Incident not found.' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const ex = existing as CiReviewSnapshot & {
    submitted_by: string; resolved_at: string | null; status: IncidentStatus; assigned_to: string | null; review_id: string | null
  }

  const newStatus = formData.get('new_status') as IncidentStatus
  if (!CI_STATUSES.includes(newStatus)) return { error: 'Pick a status.' }

  // Once reviewed & emailed, status is locked for everyone (bulk Reopen is the way back).
  if (ex.status === 'email_sent') {
    return { error: 'This incident has been reviewed and emailed. Status is locked.' }
  }
  if (!isAdmin) {
    if (user.id !== ex.submitted_by && user.id !== ex.assigned_to) return { error: 'Permission denied.' }
    const allowedForSa: IncidentStatus[] = ex.status === 'unresolved' ? ['resolved'] : ['unresolved']
    if (!allowedForSa.includes(newStatus)) {
      return { error: 'You can only toggle between Unresolved and Resolved on your own incidents.' }
    }
  } else if (ex.status === 'unresolved' && newStatus === 'email_sent') {
    return { error: 'Mark the incident as Resolved before sending the review email.' }
  }

  // See updateSACriticalIncident for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const now = new Date().toISOString()
  const patch = buildCiStatusPatch({
    from: ex.status, to: newStatus, actorId: user.id, now, resolvedAt: ex.resolved_at,
    resolutionNotes: (formData.get('resolution_notes') as string)?.trim() || null,
    reviewerNotes: (formData.get('reviewer_notes') as string)?.trim() || null,
  })

  if (newStatus !== 'email_sent') {
    if (Object.keys(patch).length === 0) return { success: true }
    // Conditional on the status we validated against: a change that landed in
    // between is reported, never silently overwritten.
    const { data: won, error } = await supabase
      .from('sa_critical_incidents').update(patch as never)
      .eq('id', id).eq('status', ex.status).is('deleted_at', null).select('id')
    if (error) return { error: error.message }
    if (!won?.length) return { error: await explainStatusConflict(supabase, id, ex.status) }
    // no revalidatePath — the callers router.refresh() (one render per click).
    return { success: true }
  }

  // ── Review & email: claim, THEN send (owner decision P2-8 A + (ii)). ─────────
  const prefs = readGroupPrefsFromForm(formData)
  const notificationEmails = (formData.get('notification_emails') as string)?.trim() ?? null
  const ccEmailsRaw = (formData.get('cc_emails') as string)?.trim() ?? null
  const bccEmailsRaw = (formData.get('bcc_emails') as string)?.trim() ?? null

  const { data: incident, error: incidentError } = await withSiteContacts(await supabase
    .from('sa_critical_incidents')
    .select('*, detachments(id, name, client_id), security_assistants:employees(full_name)')
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle())
  if (incidentError) return { error: RECIPIENTS_UNREAD_NOT_SENT }
  if (!incident) return { error: 'Incident not found.' }
  const inc = incident as unknown as IncidentEmailFields & { submitted_by: string }
  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap([inc.submitted_by]),
    configuredAlwaysToEmails(supabase),
  ])
  const recipientInput: RecipientInput = {
    inc, submitterEmail: emailMap.get(inc.submitted_by), alwaysToEmails,
    toRaw: notificationEmails, ccRaw: ccEmailsRaw, bccRaw: bccEmailsRaw, groups: prefs,
  }
  if (resolveIncidentRecipientSet(recipientInput).to.length === 0) {
    return { error: 'Add at least one recipient (all groups are off and the To box is empty).' }
  }

  // The claim: the incident's send claim (one send at a time across review AND resend) for the status and review
  // generation read above, THEN the review UPDATE fenced by its token. Two admins pressing Send together → one email; the
  // other is told.
  const sendClaim = await claimEmailSend(supabase, id, 'resolved', ex.review_id ?? null, actionStartedMs)
  if (sendClaim.outcome !== 'won') return { error: emailSendRefusal(sendClaim) }
  const claim = await claimReview(supabase, id, { ...patch, review_id: crypto.randomUUID() }, sendClaim.token)
  if (claim.error) {
    await releaseEmailSend(supabase, id, sendClaim.token)
    return { error: claim.error }
  }
  if (!claim.won) {
    await releaseEmailSend(supabase, id, sendClaim.token)
    return { error: await explainStatusConflict(supabase, id, 'resolved', { claim: true }) }
  }

  // `sendError` is the provider's own returned message (safe to show); a THROWN send has no
  // user-safe text, so it is logged and the copy below goes generic (`threw`).
  let sendError: string | null = null
  let threw = false
  let indeterminate = false
  try {
    const sent = await dispatchIncidentEmail({
      supabase, userId: user.id, incidentId: id, ...recipientInput,
      now, mode: 'single', idempotencyKey: `ci-review/${id}/${now}`, claim: sendClaim, expectStatus: 'email_sent',
    })
    indeterminate = sent.indeterminate
    sendError = sent.emailOk ? null : (sent.emailError ?? 'Email delivery failed')
  } catch (e) {
    console.error('[ci-status] review send threw', { id, error: e })
    threw = true
  }
  const sendFailed = threw || sendError !== null

  // Owner decision (ii): an unsent review goes back to the queue. Rolled back BEFORE the
  // defaults write, so a request that dies after the send strands the least.
  // A provider TIMEOUT is not a failed send (the request may have been accepted): the review stays, the claim is freed so the
  // delivery can be checked and a resend offered, and the user is told it may have gone out.
  if (indeterminate) await releaseEmailSend(supabase, id, sendClaim.token)
  const back = sendFailed && !indeterminate ? await rollbackReview(supabase, id, ex, sendClaim.token, now, user.id) : null

  // The admin's recipient choices are the next send's defaults, sent or not.
  await saveRecipientDefaults(supabase, now, notificationEmails ?? '', ccEmailsRaw ?? '', bccEmailsRaw ?? '', prefs)

  if (!sendFailed) return { success: true }
  if (indeterminate) return { error: `${CI_EMAIL_SEND_INDETERMINATE} The incident stays Reviewed & Emailed.`, wrote: true }
  const stranded = !!back && 'error' in back
  if (threw) {
    return {
      error: stranded
        ? "The email couldn't be sent, and the incident could not be moved back to Resolved — refresh and check it."
        : "The email couldn't be sent — try again. The incident is back in Resolved.",
      wrote: true,
    }
  }
  return {
    error: stranded
      ? `The email could not be sent (${sendError}), and the incident could not be moved back to Resolved — refresh and check it.`
      : `The email could not be sent (${sendError}). The incident is back in Resolved — fix the problem and try again.`,
    wrote: true,
  }
}

export async function resendIncidentEmail(
  id: string,
  _prevState: { error?: string; success?: boolean },
  formData: FormData
): Promise<{ error?: string; success?: boolean; emailError?: string; wrote?: boolean }> {
  const actionStartedMs = Date.now()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return { error: 'Admin access required.' }

  // See updateSACriticalIncident for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  // No revalidatePath. The notification_settings upsert is the only write before the send, so a
  // returned { error } AFTER it carries `wrote: true` and every refusal before it (auth, gates,
  // incident gone, review email in flight, empty To) carries none — the callers (IncidentViewSheet,
  // CriticalIncidentDetail) router.refresh() on success and on `wrote`, never on a pre-write
  // refusal (one render per click).
  const notificationEmails = (formData.get('notification_emails') as string)?.trim() ?? ''
  const ccEmailsRaw = (formData.get('cc_emails') as string)?.trim() ?? ''
  const bccEmailsRaw = (formData.get('bcc_emails') as string)?.trim() ?? ''
  const prefs = readGroupPrefsFromForm(formData)
  const now = new Date().toISOString()

  const { data: incident, error: incidentError } = await withSiteContacts(await supabase
    .from('sa_critical_incidents')
    .select('*, detachments(id, name, client_id), security_assistants:employees(full_name)')
    .eq('id', id)
    .is('deleted_at', null)
    .single())
  if (incidentError && incidentError.code !== 'PGRST116') return { error: RECIPIENTS_UNREAD_NOT_SENT }
  if (!incident) return { error: 'Incident not found.' }

  const inc = incident as unknown as IncidentEmailFields & {
    submitted_by: string; status: IncidentStatus; reviewed_at: string | null; last_emailed_at: string | null; review_id: string | null
  }
  // A review claim's own send may still be going out (see isReviewEmailInFlight): a second email
  // now would double up. Refused before the defaults are saved, like the empty-To case below.
  // Kept next to the send claim for a review still sending from the previous deploy (it took no claim).
  if (isReviewEmailInFlight(inc, Date.now())) return { error: CI_REVIEW_EMAIL_IN_FLIGHT }
  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap([inc.submitted_by]),
    configuredAlwaysToEmails(supabase),
  ])
  const recipientInput: RecipientInput = {
    inc, submitterEmail: emailMap.get(inc.submitted_by), alwaysToEmails,
    toRaw: notificationEmails, ccRaw: ccEmailsRaw, bccRaw: bccEmailsRaw, groups: prefs,
  }
  if (resolveIncidentRecipientSet(recipientInput).to.length === 0) {
    return { error: 'Add at least one recipient (all groups are off and the To box is empty).' }
  }

  // One send at a time per incident: refused (no write) while another send holds the claim or the row moved on since it was read.
  // Taken after the pure checks and BEFORE the defaults write, so a refusal keeps the `wrote` contract above.
  // A resend keeps working on any status (the detail page offers it on a reopened row).
  const sendClaim = await claimEmailSend(supabase, id, inc.status ?? null, inc.review_id ?? null, actionStartedMs)
  if (sendClaim.outcome !== 'won') return { error: emailSendRefusal(sendClaim) }

  let sent: Awaited<ReturnType<typeof dispatchIncidentEmail>> | null = null
  try {
    await saveRecipientDefaults(supabase, now, notificationEmails, ccEmailsRaw, bccEmailsRaw, prefs)
    sent = await dispatchIncidentEmail({
      supabase, userId: user.id, incidentId: id, ...recipientInput,
      now, mode: 'resend', idempotencyKey: `ci-resend/${id}/${now}`, claim: sendClaim, expectStatus: inc.status ?? null,
    })
  } finally {
    // A delivered send already cleared the claim with its snapshot; anything else frees it here.
    if (!sent?.emailOk) await releaseEmailSend(supabase, id, sendClaim.token)
  }

  if (sent.emailError === 'no-recipients') {
    return { error: 'Add at least one recipient (all groups are off and the To box is empty).', wrote: true }
  }
  return sent.emailOk ? { success: true } : { success: true, emailError: sent.emailError ?? undefined }
}

/**
 * Resend the incident email to exactly the recipients of the last send.
 *
 * Reads the `last_email_recipients` snapshot and replays it verbatim: the
 * snapshot addresses go in as the manual To/CC/BCC and **every auto-group is
 * switched off**, so the fold can't quietly add somebody who wasn't on the
 * original (a client contact added to the site since, a changed ops mailbox).
 * "Same recipients as last time" has to mean exactly that, or the button is a
 * trap on an email that has already gone to a client.
 *
 * Note this deliberately does NOT touch the saved `notification_settings`
 * defaults — replaying one incident's history shouldn't rewrite the defaults
 * every other send starts from.
 */
export async function resendIncidentEmailToLastRecipients(
  id: string,
): Promise<{ error?: string; success?: boolean; emailError?: string; to?: string[] }> {
  const actionStartedMs = Date.now()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) return { error: 'Admin access required.' }

  // See updateSACriticalIncident for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const { data: incident, error: incidentError } = await withSiteContacts(await supabase
    .from('sa_critical_incidents')
    .select('*, detachments(id, name, client_id), security_assistants:employees(full_name)')
    .eq('id', id)
    .is('deleted_at', null)
    .single())
  if (incidentError && incidentError.code !== 'PGRST116') return { error: RECIPIENTS_UNREAD_NOT_SENT }
  if (!incident) return { error: 'Incident not found.' }

  const inc = incident as unknown as IncidentEmailFields & {
    submitted_by: string; status: IncidentStatus; reviewed_at: string | null; last_emailed_at: string | null; review_id: string | null
    last_email_recipients: { to?: string[]; cc?: string[]; bcc?: string[] } | null
  }
  // Same refusal as the single resend: a review claim's own send may still be going out, and a replay now would double up. Nothing is written before it.
  if (isReviewEmailInFlight(inc, Date.now())) return { error: CI_REVIEW_EMAIL_IN_FLIGHT }
  const snap = inc.last_email_recipients
  if (!snap?.to?.length) {
    return { error: 'This incident has no previous send to copy. Use “Resend Email” and pick recipients.' }
  }

  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap([inc.submitted_by]),
    configuredAlwaysToEmails(supabase),
  ])
  const now = new Date().toISOString()
  const allGroupsOff = Object.fromEntries(
    AUTO_GROUP_KEYS.map((k) => [k, { include: false, channel: 'to' as RecipientChannel }]),
  ) as Record<AutoGroupKey, { include: boolean; channel: RecipientChannel }>

  // One send at a time per incident (see resendIncidentEmail); any status, like the single resend.
  // The claim also names the recipient snapshot this replay read: a send that finished since replaced it, and replaying the old list
  // could email an address the other admin removed, so that is a conflict instead.
  const sendClaim = await claimEmailSend(supabase, id, inc.status ?? null, inc.review_id ?? null, actionStartedMs, { lastEmailedAt: inc.last_emailed_at ?? null })
  if (sendClaim.outcome !== 'won') return { error: emailSendRefusal(sendClaim) }

  let sent: Awaited<ReturnType<typeof dispatchIncidentEmail>> | null = null
  try {
    sent = await dispatchIncidentEmail({
      supabase, userId: user.id, incidentId: id, inc,
      submitterEmail: emailMap.get(inc.submitted_by),
      alwaysToEmails,
      toRaw: snap.to.join(', '),
      ccRaw: (snap.cc ?? []).join(', '),
      bccRaw: (snap.bcc ?? []).join(', '),
      groups: allGroupsOff,
      now,
      mode: 'resend',
      idempotencyKey: `ci-resend-last/${id}/${now}`,
      claim: sendClaim,
      expectStatus: inc.status ?? null,
    })
  } finally {
    if (!sent?.emailOk) await releaseEmailSend(supabase, id, sendClaim.token)
  }

  if (sent.emailError === 'no-recipients') return { error: 'The previous recipient list is empty.' }
  // no revalidatePath — CriticalIncidentDetail's resend handler router.refresh()es (one render per click).
  return sent.emailOk
    ? { success: true, to: sent.to }
    : { success: true, to: sent.to, emailError: sent.emailError ?? undefined }
}

type BulkRow = IncidentEmailFields & CiReviewSnapshot & {
  id: string; submitted_by: string; status: IncidentStatus; last_emailed_at?: string | null
  review_id?: string | null; email_send_claim?: string | null; email_send_claimed_at?: string | null
}
// No reviewer_notes: the bulk claim writes none and the rollback leaves the column alone (owner decision 2026-10-07).
const BULK_EMAIL_SELECT = `${CI_EMAIL_SELECT_FIELDS}, status, review_status, reviewer_id, reviewed_at, last_emailed_at, review_id, email_send_claim, email_send_claimed_at`

function dedupeIds(ids: string[]): string[] {
  return Array.isArray(ids) ? [...new Set(ids.filter((x) => typeof x === 'string' && x))] : []
}

/** Admin + reports-sa EDIT, shared by the three bulk actions. */
async function bulkGate(supabase: Supa): Promise<{ userId: string } | { error: string }> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single()
  if (!isAdminRole(activeRolesOf(profile as { roles: string[]; status: string } | null))) return { error: 'Admin access required.' }
  // See updateSACriticalIncident for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }
  return { userId: user.id }
}

/** Every selected row, read in chunks of 50 and PAGED (selectAllInChunks throws
 *  on any chunk error — a short read must never look like "fewer eligible"). */
async function readBulkRows<T>(supabase: Supa, ids: string[], columns: string): Promise<T[] | null> {
  try {
    const rows = await selectAllInChunks<T>(ids, (chunk) =>
      supabase.from('sa_critical_incidents').select(columns).in('id', chunk).is('deleted_at', null))
    // The site / company contacts, for a read that embeds `detachments`. Failed contacts fail the whole read.
    const { data, error } = await withSiteContacts({ data: rows, error: null })
    return error ? null : data
  } catch (e) {
    console.error('[ci-bulk] read failed', { error: e })
    return null
  }
}

/** Conditional chunked status write: only rows still in `from` change. */
async function casStatusChunks(
  supabase: Supa, ids: string[], from: IncidentStatus, patch: object,
  /** A reopen of a reviewed row: leave a row alone while its email is still being sent (a claim younger than the lease). The database
   *  guard refuses the same write (55006), so this only keeps one such row from failing its whole chunk. */
  opts: { skipLiveSendClaim?: boolean } = {},
) {
  const leaseStart = new Date(Date.now() - CI_EMAIL_SEND_LEASE_MS).toISOString()
  let processed = 0, raced = 0, failed = 0
  const failedIds: string[] = []
  for (const chunk of chunkIds(ids)) {
    let q = supabase
      .from('sa_critical_incidents').update(patch as never)
      .in('id', chunk).eq('status', from).is('deleted_at', null)
    if (opts.skipLiveSendClaim) q = q.or(`email_send_claim.is.null,email_send_claimed_at.lt.${leaseStart}`)
    const { data, error } = await q.select('id')
    if (error) {
      console.error('[ci-bulk] chunk write failed', { error })
      failed += chunk.length
      failedIds.push(...chunk)
      continue
    }
    const n = (data ?? []).length
    processed += n
    raced += chunk.length - n
  }
  return { processed, raced, failed, failedIds }
}

function allGroupsOffAndNoTo(groupPrefs: RecipientPrefs | undefined, to: string | undefined): boolean {
  return !!groupPrefs && AUTO_GROUP_KEYS.every((k) => !groupPrefs[k].include) && parseEmailList(to).length === 0
}

/**
 * Admin-only batch status change for the Critical Incident list.
 * - `resolved`   : acts only on currently-unresolved rows (conditional, chunked).
 * - `email_sent` : acts only on currently-resolved rows (an incident must be
 *                  resolved before it can be reviewed & emailed). Per row: claim
 *                  (conditional UPDATE), THEN send one incident email; a failed
 *                  send is rolled back to Resolved & Pending Review.
 * Status is re-validated server-side, so a stale selection can't skip a stage.
 * Counts: processed = changed (or sent); skipped = not eligible, gone, or changed
 * by someone else first; failed = write error or send failure (a failed send
 * is rolled back); rollbackFailed = a failed send whose rollback did not apply
 * (its own bucket — see CiBulkCounts).
 */
export async function bulkUpdateIncidentStatus(
  ids: string[],
  newStatus: 'resolved' | 'email_sent',
  notificationEmails?: string,
  ccEmails?: string,
  bccEmails?: string,
  groupPrefs?: RecipientPrefs,
): Promise<CiBulkResult> {
  const actionStartedMs = Date.now()
  const supabase = await createClient()
  const g = await bulkGate(supabase)
  if ('error' in g) return g
  const unique = dedupeIds(ids)
  if (unique.length === 0) return { error: 'No incidents selected.' }
  const isEmail = newStatus === 'email_sent'
  const cap = isEmail ? CI_BULK_EMAIL_CAP : CI_BULK_STATUS_CAP
  if (unique.length > cap) return { error: tooManySelected(unique.length, cap, isEmail) }
  const now = new Date().toISOString()

  if (!isEmail) {
    const rows = await readBulkRows<{ id: string; status: IncidentStatus }>(supabase, unique, 'id, status')
    if (!rows) return { error: CI_BULK_READ_FAILED }
    const eligible = rows.filter((r) => r.status === 'unresolved').map((r) => r.id)
    if (eligible.length === 0) return { error: 'None of the selected incidents are unresolved.' }
    const patch = buildCiStatusPatch({ from: 'unresolved', to: 'resolved', actorId: g.userId, now, resolvedAt: null })
    const w = await casStatusChunks(supabase, eligible, 'unresolved', patch)
    // no revalidatePath — IncidentDashboard.runBulk router.refresh()es in a finally (one render per click).
    return { ok: true, processed: w.processed, skipped: unique.length - eligible.length + w.raced, failed: w.failed, failedIds: w.failedIds }
  }

  if (allGroupsOffAndNoTo(groupPrefs, notificationEmails)) {
    return { error: 'Add at least one recipient — all category toggles are off and the To box is empty.' }
  }
  const rows = await readBulkRows<BulkRow>(supabase, unique, BULK_EMAIL_SELECT)
  if (!rows) return { error: CI_BULK_READ_FAILED }
  const eligible = rows.filter((r) => r.status === 'resolved')
  if (eligible.length === 0) return { error: 'Only resolved incidents can be reviewed & emailed — none of the selected are resolved.' }

  await saveRecipientDefaults(supabase, now, notificationEmails, ccEmails, bccEmails, groupPrefs)

  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap(eligible.map((r) => r.submitted_by)),
    configuredAlwaysToEmails(supabase),
  ])
  // One email-pause read for the whole batch (see onceAsync).
  const deliveryAvailable = onceAsync(emailDeliveryAvailable)
  const patch = buildCiStatusPatch({ from: 'resolved', to: 'email_sent', actorId: g.userId, now, resolvedAt: null })

  // Buckets: every unique id lands in exactly one (see CiBulkCounts).
  let processed = 0, failed = 0, skippedNoRecipients = 0, rollbackFailed = 0, skippedInFlight = 0, sendUnconfirmed = 0
  const failedIds: string[] = []
  let skipped = unique.length - eligible.length
  let notStarted: string[] = []
  for (const [i, row] of eligible.entries()) {
    // No row is claimed that the action could not finish: the rest stay as they are, to be sent again.
    if (!hasTimeForBulkEmailRow(actionStartedMs, Date.now())) { notStarted = eligible.slice(i).map((r) => r.id); break }
    const recipientInput: RecipientInput = {
      inc: row, submitterEmail: emailMap.get(row.submitted_by), alwaysToEmails,
      toRaw: notificationEmails, ccRaw: ccEmails, bccRaw: bccEmails, groups: groupPrefs,
    }
    if (resolveIncidentRecipientSet(recipientInput).to.length === 0) { skippedNoRecipients++; continue }
    // Per row: the incident's send claim for the status + review generation the batch read (only a row still 'resolved' is
    // sent), THEN the review UPDATE fenced by its token (see updateIncidentStatus).
    const sendClaim = await claimEmailSend(supabase, row.id, 'resolved', row.review_id ?? null, actionStartedMs)
    if (sendClaim.outcome === 'error') { failed++; failedIds.push(row.id); continue }
    if (sendClaim.outcome === 'in_flight') { skippedInFlight++; continue }
    if (sendClaim.outcome !== 'won') { skipped++; continue }   // changed / gone / denied
    const claim = await claimReview(supabase, row.id, { ...patch, review_id: crypto.randomUUID() }, sendClaim.token)
    if (claim.error) {
      console.error('[ci-bulk] claim failed', { id: row.id, error: claim.error })
      await releaseEmailSend(supabase, row.id, sendClaim.token)
      failed++; failedIds.push(row.id); continue
    }
    if (!claim.won) { await releaseEmailSend(supabase, row.id, sendClaim.token); skipped++; continue }
    let ok = false
    let indeterminate = false
    try {
      const sent = await dispatchIncidentEmail({
        supabase, userId: g.userId, incidentId: row.id, ...recipientInput,
        now, mode: 'bulk', deliveryAvailable, idempotencyKey: `ci-bulk/${row.id}/${now}`, claim: sendClaim, expectStatus: 'email_sent',
      })
      ok = sent.emailOk
      indeterminate = sent.indeterminate
    } catch (e) {
      console.error('[ci-bulk] send threw', { id: row.id, error: e })
    }
    if (ok) { processed++; continue }
    // A provider timeout is not a failed send (see updateIncidentStatus): no rollback, the claim is freed, the row is reported as unconfirmed.
    if (indeterminate) { await releaseEmailSend(supabase, row.id, sendClaim.token); sendUnconfirmed++; continue }
    // Unsent → back to the review queue AND the claim freed, in one write conditional on still being our claim
    // (rollbackReview logs a rollback that did not apply). A rollback that did
    // not apply is its own bucket: the row may be stranded in email_sent.
    const back = await rollbackReview(supabase, row.id, row, sendClaim.token, now, g.userId)
    if ('error' in back) rollbackFailed++
    else failed++
    failedIds.push(row.id)
  }
  // no revalidatePath — IncidentDashboard.runBulk refreshes once after the run (one render per click).
  return {
    ok: true, processed, skipped, failed, skippedNoRecipients, rollbackFailed,
    ...(skippedInFlight > 0 ? { skippedInFlight } : {}), ...(sendUnconfirmed > 0 ? { sendUnconfirmed } : {}),
    ...(notStarted.length > 0 ? { notStarted } : {}), failedIds,
  }
}

/**
 * Admin-only batch REOPEN — steps selected incidents one stage back, re-validated
 * server-side so a stale selection can't skip stages. The columns each step
 * writes live in buildCiStatusPatch (lib/critical-incidents/status-transition.ts).
 * - toStatus 'resolved'   : only acts on 'email_sent' rows.
 * - toStatus 'unresolved' : only acts on 'resolved' rows.
 */
export async function bulkReopenIncidents(
  ids: string[],
  toStatus: 'resolved' | 'unresolved',
): Promise<CiBulkResult> {
  const supabase = await createClient()
  const g = await bulkGate(supabase)
  if ('error' in g) return g
  const unique = dedupeIds(ids)
  if (unique.length === 0) return { error: 'No incidents selected.' }
  if (unique.length > CI_BULK_STATUS_CAP) return { error: tooManySelected(unique.length, CI_BULK_STATUS_CAP, false) }

  const from: IncidentStatus = toStatus === 'resolved' ? 'email_sent' : 'resolved'
  const rows = await readBulkRows<{ id: string; status: IncidentStatus }>(supabase, unique, 'id, status')
  if (!rows) return { error: CI_BULK_READ_FAILED }
  const eligible = rows.filter((r) => r.status === from).map((r) => r.id)
  if (eligible.length === 0) return { error: `None of the selected incidents are ${from.replace('_', ' ')}.` }

  const now = new Date().toISOString()
  const patch = buildCiStatusPatch({ from, to: toStatus, actorId: g.userId, now, resolvedAt: null })
  const w = await casStatusChunks(supabase, eligible, from, patch, { skipLiveSendClaim: from === 'email_sent' })
  // no revalidatePath — IncidentDashboard.doReopen router.refresh()es (one render per click).
  return { ok: true, processed: w.processed, skipped: unique.length - eligible.length + w.raced, failed: w.failed, failedIds: w.failedIds }
}

/**
 * Admin-only batch RESEND of the incident email for already-reviewed
 * ('email_sent') incidents. Does not change status. Best-effort per row.
 * Counts: processed = sent; skipped = not email_sent / gone; skippedInFlight =
 * review email still sending; skippedNoRecipients = nobody on To, nothing attempted; failed = send
 * failed (recorded on each incident).
 */
export async function bulkResendIncidentEmail(
  ids: string[],
  notificationEmails: string,
  ccEmails?: string,
  bccEmails?: string,
  groupPrefs?: RecipientPrefs,
): Promise<CiBulkResult> {
  const actionStartedMs = Date.now()
  const supabase = await createClient()
  const g = await bulkGate(supabase)
  if ('error' in g) return g
  const unique = dedupeIds(ids)
  if (unique.length === 0) return { error: 'No incidents selected.' }
  if (unique.length > CI_BULK_EMAIL_CAP) return { error: tooManySelected(unique.length, CI_BULK_EMAIL_CAP, true) }

  if (allGroupsOffAndNoTo(groupPrefs, notificationEmails)) {
    return { error: 'Add at least one recipient — all category toggles are off and the To box is empty.' }
  }
  const all = await readBulkRows<BulkRow>(supabase, unique, BULK_EMAIL_SELECT)
  if (!all) return { error: CI_BULK_READ_FAILED }
  // A row whose email is still going out is skipped, not resent: a live send claim, or (a review still sending from the previous
  // deploy, which took no claim) isReviewEmailInFlight. Advisory pre-filter, counted once; the claim in the loop decides.
  const nowMs = Date.now()
  const sentRows = all.filter((r) => r.status === 'email_sent')
  const rows = sentRows.filter((r) => !isReviewEmailInFlight(r, nowMs) && !hasLiveEmailSendClaim(r, nowMs))
  const inFlight = sentRows.length - rows.length
  // Every eligible row still sending: counts, not an error, so the dashboard deselects them like a mixed batch. No defaults write, no sends.
  if (rows.length === 0 && inFlight > 0) {
    return { ok: true, processed: 0, skipped: unique.length - inFlight, failed: 0, skippedNoRecipients: 0, skippedInFlight: inFlight, failedIds: [] }
  }
  if (rows.length === 0) return { error: 'Only reviewed (email-sent) incidents can be resent — none of the selected qualify.' }

  const now = new Date().toISOString()
  await saveRecipientDefaults(supabase, now, notificationEmails, ccEmails, bccEmails, groupPrefs)

  // Per-incident auto-recipients: reporting SA; the configured ops mailbox is
  // shared across the batch.
  const [emailMap, alwaysToEmails] = await Promise.all([
    submitterEmailMap(rows.map((r) => r.submitted_by)),
    configuredAlwaysToEmails(supabase),
  ])
  // One email-pause read for the whole batch (see onceAsync).
  const deliveryAvailable = onceAsync(emailDeliveryAvailable)

  let processed = 0, failed = 0, skippedNoRecipients = 0, skippedByClaim = 0, inFlightByClaim = 0, sendUnconfirmed = 0
  const failedIds: string[] = []
  let notStarted: string[] = []
  for (const [i, row] of rows.entries()) {
    // No row is claimed that the action could not finish (as in the review path).
    if (!hasTimeForBulkEmailRow(actionStartedMs, Date.now())) { notStarted = rows.slice(i).map((r) => r.id); break }
    // The try covers the claim + the send only: once a send was delivered nothing below can move the row into `failed`.
    let sent: Awaited<ReturnType<typeof dispatchIncidentEmail>> | null = null
    let token: string | null = null
    try {
      const recipientInput: RecipientInput = {
        inc: row, submitterEmail: emailMap.get(row.submitted_by), alwaysToEmails,
        toRaw: notificationEmails, ccRaw: ccEmails, bccRaw: bccEmails, groups: groupPrefs,
      }
      // Nobody on To (the row's own site/client lists are empty and the batch To is blank): not a
      // failed send — nothing was attempted. Same pre-check as the review path.
      if (resolveIncidentRecipientSet(recipientInput).to.length === 0) { skippedNoRecipients++; continue }
      // Right before this row's own dispatch: the claim for the status + review generation the batch read, so a row reopened
      // and re-reviewed (or sending right now) since is never sent a stale resend.
      const sendClaim = await claimEmailSend(supabase, row.id, 'email_sent', row.review_id ?? null, actionStartedMs)
      if (sendClaim.outcome === 'error') { failed++; failedIds.push(row.id); continue }
      if (sendClaim.outcome === 'in_flight') { inFlightByClaim++; continue }
      if (sendClaim.outcome !== 'won') { skippedByClaim++; continue }   // changed / gone / denied
      token = sendClaim.token
      sent = await dispatchIncidentEmail({
        supabase, userId: g.userId, incidentId: row.id, ...recipientInput,
        now, mode: 'bulk_resend', deliveryAvailable, idempotencyKey: `ci-bulk-resend/${row.id}/${now}`, claim: sendClaim, expectStatus: 'email_sent',
      })
    } catch (e) {
      console.error('[ci-bulk] resend threw', { id: row.id, error: e })
      failed++
      failedIds.push(row.id)
    }
    if (token && !sent?.emailOk) await releaseEmailSend(supabase, row.id, token)   // a delivered send cleared it with its snapshot
    if (!sent) continue
    if (sent.emailOk) processed++
    else if (sent.indeterminate) sendUnconfirmed++   // timed out: may have been sent, so not a failure to retry
    else { failed++; failedIds.push(row.id) }
  }
  const totalInFlight = inFlight + inFlightByClaim
  return {
    ok: true, processed, skipped: unique.length - rows.length - inFlight + skippedByClaim, failed, skippedNoRecipients,
    ...(totalInFlight > 0 ? { skippedInFlight: totalInFlight } : {}), ...(sendUnconfirmed > 0 ? { sendUnconfirmed } : {}),
    ...(notStarted.length > 0 ? { notStarted } : {}), failedIds,
  }
}

/**
 * Reassign detachment and/or owning SA of selected Critical Incidents (bulk +
 * single-row via a 1-element array). Admin-only. Re-reads, skips no-ops,
 * chunks writes ≤50, writes one audit row.
 */
export async function reassignIncidents(
  ids: string[],
  target: { detachmentId?: string; saId?: string },
): Promise<{ updated: number; skipped: number; updatedIds: string[]; ownershipSkipped?: boolean; error?: string }> {
  const access = await requireSaOrAdmin()
  if (!access.isAdmin) return { updated: 0, skipped: 0, updatedIds: [], error: 'Admin access required to reassign.' }
  // See updateSACriticalIncident for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { updated: 0, skipped: 0, updatedIds: [], error: gate.error }
  if (ids.length === 0) return { updated: 0, skipped: 0, updatedIds: [] }
  if (ids.length > REASSIGN_CAP) return { updated: 0, skipped: 0, updatedIds: [], error: `Too many selected (max ${REASSIGN_CAP}).` }
  if (!target.detachmentId && !target.saId) return { updated: 0, skipped: 0, updatedIds: [], error: 'Pick a detachment or an SA.' }

  const supabase = await createClient()
  const rows = await selectInChunks<{ id: string; detachment_id: string | null; sa_id: string | null }>(
    ids,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('sa_critical_incidents')
      .select('id, detachment_id, sa_id')
      .in('id', chunk)
      .is('deleted_at', null),
  )

  // Ownership follows the reassignment (lib/reports/reassign.ts). `sa_id` is
  // employees.id, `assigned_to` is profiles.id — bridge via employees.user_id
  // (there is no profiles.employee_id). An employee with no login (user_id
  // IS NULL) can't receive ownership; buildReassignPatch leaves assigned_to
  // untouched in that case rather than writing null (which would strip the
  // current owner and leave the case unowned).
  let assignedTo: string | null | undefined
  let ownershipSkipped = false
  if (target.saId) {
    const { data: employee, error: empErr } = await (supabase as any)
      .from('employees')
      .select('user_id')
      .eq('id', target.saId)
      .maybeSingle()
    if (empErr) return { updated: 0, skipped: 0, updatedIds: [], error: empErr.message }
    assignedTo = (employee as { user_id: string | null } | null)?.user_id ?? null
    if (!assignedTo) ownershipSkipped = true
  }

  const now = new Date().toISOString()
  const { changedIds } = partitionReassign(rows, target)
  const patch = buildReassignPatch({
    ...target,
    assignedTo,
    ...(assignedTo ? { assignedBy: access.userId, assignedAt: now } : {}),
  })

  let updated = 0
  let writeError: string | undefined
  for (let i = 0; i < changedIds.length; i += 50) {
    const chunk = changedIds.slice(i, i + 50)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('sa_critical_incidents').update(patch as never).in('id', chunk)
    if (error) { writeError = error.message; break }
    updated += chunk.length
  }

  const updatedIds = changedIds.slice(0, updated)
  const skipped = ids.length - updated

  if (updated > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.critical_incident.reassign,
      resourceType: 'sa_critical_incident',
      metadata: {
        count: updated,
        ...(target.detachmentId ? { detachment_id: target.detachmentId } : {}),
        ...(target.saId ? { sa_id: target.saId } : {}),
        ids: updatedIds.slice(0, REASSIGN_CAP),
      },
    })
    // Fire-and-forget admin-inbox broadcast. NOTE: admin_notifications has no
    // per-recipient targeting (Phase 1), so the in-app row is visible to ALL admins
    // via RLS — it is NOT scoped to the gaining detachment. The registry row's
    // `audience` jsonb only scopes the email channel (not enabled for this kind).
    // The detachment_id passed here is for deep-link context, not audience scoping.
    // When only saId changes (no detachmentId), we skip the notice entirely since
    // there is no gaining-detachment context to attach to the broadcast row.
    // Fire-and-forget: a notify failure must not block the successful reassign.
    if (target.detachmentId) {
      notifyAdmins(
        {
          allFailed: 'queue',
          type: 'report.reassigned',
          priority: 'medium',
          detachmentId: target.detachmentId,
          resourceType: 'sa_critical_incident',
          title: `${updated} Critical Incident${updated === 1 ? '' : 's'} reassigned to your detachment`,
          body: `${updated} Critical Incident${updated === 1 ? ' was' : 's were'} reassigned to your detachment${target.saId ? ' with a new owning SA' : ''}.`,
          payload: { count: updated, kind: 'critical_incident', ...(target.saId ? { sa_id: target.saId } : {}) },
        },
        { detachmentId: target.detachmentId },
      ).catch((err) => console.error('[reassignIncidents] notify failed', err))
    }
  }

  // no revalidatePath — IncidentDashboard.doReassign and CriticalIncidentDetail's reassign confirm
  // router.refresh() whenever updated > 0, even with a writeError (one render per click).
  return { updated, skipped, updatedIds, ownershipSkipped, error: writeError }
}
