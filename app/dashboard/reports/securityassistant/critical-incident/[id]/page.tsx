import { photoHref } from '@/lib/storage/media-href'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { withSiteContacts } from '@/lib/critical-incidents/site-contacts'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { hasSuperAdminRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import CriticalIncidentDetail from './CriticalIncidentDetail'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getIncidentAutoRecipients } from '../actions'
import { getAssignableUsers, getUirsBeforeIncident } from '../assign-actions'
import { getCiNudgeStatus } from '../nudge-actions'
import { resolveCiRecipients } from '@/lib/detachments/ci-recipients'
import { normalizeRecipientPrefs } from '@/lib/reports/incident-recipients'
import type { SaCriticalIncident } from '@/types/reports'
import { getRequestNow } from '@/lib/datetime/request-now'
import { ReportTextProvider } from '@/components/reports/ai-grammar/ReportTextProvider'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { ciRatesAudience } from '@/lib/ai-grammar/rates-scope'
import { NarrativeHistoryProvider } from '@/components/reports/ai-grammar/NarrativeHistory'
import { CI_NARRATIVE_FIELDS, pickNarrativeValues } from '@/lib/reports/narrative-fields'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { profileName } from '@/lib/profiles/profile-names'

export const metadata = { title: 'Critical Incident' }
// Sending an incident email from this page reads its files first: CI_EMAIL_ACTION_MAX_SECONDS (lib/critical-incidents).
export const maxDuration = 300


export default async function SACriticalIncidentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ edit?: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const [{ id }, { edit }] = await Promise.all([params, searchParams])
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profileData } = await supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profileData)
  const isElevated = isAdminRole(roles) || roles.includes('supervisor')
  // Route gate: sa/admin(-variant)/supervisor only — a case can be shared at
  // the widest tier (admins_sa_supervisors), so a supervisor must be able to
  // reach this page; anyone else (a guard) is bounced to their own dashboard
  // rather than seeing a correctly-scoped page with no Assign picker / UIR
  // card (D15b).
  if (!isElevated && !roles.includes('sa')) redirect('/dashboard')

  const adminSb = createAdminClient()
  const [{ data, contacts }, { data: notifData }, { data: liveTok }, assignableUsers, uirsBefore, showSaCoaching, nudgeStatus] = await Promise.all([
    // Only an admin's recipient preview needs the site and company recipient lists: the server reads them behind the role
    // check above, and they are kept apart from the incident row that goes to the client component.
    supabase
      .from('sa_critical_incidents')
      .select('*, detachments(id, name, client_id), security_assistants:employees(full_name), owner:profiles!assigned_to(full_name)')
      .eq('id', id)
      .is('deleted_at', null)
      .single()
      .then(async (res) => {
        if (!isAdminRole(roles)) return { data: res.data, contacts: null }
        const merged = await withSiteContacts(res)
        // A failed contact read is an error of the page, never a preview without recipients.
        if (!res.error && merged.error) throw new Error('Could not load the report. Try again.')
        return { data: res.data, contacts: merged.data?.detachments ?? null }
      }),
    // Saved recipient defaults. `notification_settings` is admin-only at the RLS
    // layer (its one policy is the `'admin' = any(profiles.roles)` check), and
    // this route also admits supervisors and SAs — so ask only when the answer
    // can come back, exactly as the list page does. `maybeSingle`, not `single`:
    // there is no row at all until the first send saves one.
    isAdminRole(roles)
      ? supabase.from('notification_settings').select('emails, cc_emails, bcc_emails, recipient_prefs').eq('type', 'critical_incident').maybeSingle()
      : Promise.resolve({ data: null }),
    // "Link live" chip — ci_share_tokens is admin-RLS-only → service-role client.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adminSb as any)
      .from('ci_share_tokens')
      .select('token')
      .eq('critical_incident_id', id)
      .is('revoked_at', null)
      .gt('expires_at', new Date(getRequestNow()).toISOString())
      .limit(1)
      .maybeSingle(),
    getAssignableUsers(),
    getUirsBeforeIncident(id),
    // The header's "Coaching →" link: the CI rates / coaching audience (switch + rates scope). Started with the loads above
    // so it never serialises the page; never rejects. A hint — the coaching page and its action keep their own gates.
    ciRatesAudience(),
    // "Nudged 3h ago" chip: the latest Nudge owner reminder (admins only, null for everyone else). Never rejects.
    isAdminRole(roles) ? getCiNudgeStatus(id) : Promise.resolve(null),
  ])
  const shareLinkLive = !!liveTok

  if (!data) notFound()

  const incident = data as unknown as SaCriticalIncident & {
    detachments: { name: string; client_id: string | null } | null
    security_assistants: { full_name: string } | null
    owner: { full_name: string | null } | null
  }
  // Admins only, and never part of the `incident` prop.
  const siteContacts = contacts as unknown as {
    client_email_recipients: string[] | null
    clients: { client_email_recipients: string[] | null } | null
  } | null

  const isAdmin = isAdminRole(activeRolesOf(profileData))
  // Auto-added To recipients (SA + ops mailbox), resolved server-side so the
  // send/resend panels can preview them. Admins only.
  const autoRecipients = isAdmin
    ? await getIncidentAutoRecipients(id)
    : { to: [], detachmentEmail: null, clientRecipients: [], clientCc: [], clientBcc: [], saOps: [], invalid: [], bounced: [] }

  // Client-level CI email recipients for this site (site override → client fallback).
  // Read-only preview so a reviewer can see who will be added before a (re)send.
  const clientRecipients = isAdmin ? resolveCiRecipients({
    site: siteContacts?.client_email_recipients,
    client: siteContacts?.clients?.client_email_recipients,
  }) : []

  // Remembered recipient group preferences (which auto-groups are on/off, To vs CC).
  const notifDataWithPrefs = notifData as { emails?: string; cc_emails?: string; bcc_emails?: string; recipient_prefs?: unknown } | null
  const recipientPrefs = normalizeRecipientPrefs(notifDataWithPrefs?.recipient_prefs)

  // Deep-links for the "fix" links shown when an address is invalid/missing.
  // Client-related fix links open the specific client's edit form
  // (?client=<id>) when we know the client id; fall back to the bare list
  // when we don't (never emit `?client=undefined`).
  const clientCompanyUrl = incident.detachments?.client_id
    ? `/dashboard/admin/clients/companies?client=${incident.detachments.client_id}`
    : '/dashboard/admin/clients/companies'
  const recipientFixLinks = {
    detachment_email: incident.detachment_id
      ? `/dashboard/admin/clients/detachments/${incident.detachment_id}`
      : undefined,
    client_recipients: clientCompanyUrl,
    client_cc: clientCompanyUrl,
    client_bcc: clientCompanyUrl,
  }

  // Resolve the name of the admin who last emailed this incident (audit trail).
  let lastEmailedByName: string | null = null
  if (isAdmin && incident.last_emailed_by) {
    const { data: by } = await supabase
      .from('profiles').select('full_name, first_name, last_name').eq('id', incident.last_emailed_by)
      .maybeSingle<{ full_name: string | null; first_name: string | null; last_name: string | null }>()
    lastEmailedByName = profileName(by)
  }
  const isSuperAdmin = hasSuperAdminRole(activeRolesOf(profileData))
  const canEdit = isAdmin || user.id === incident.submitted_by
  const canResolve = isAdmin || user.id === incident.submitted_by
  // Who could review this CI (assertCanEditCi's row rule). A hint, not the gate.
  const canReviewAi = isAdmin || user.id === incident.submitted_by || user.id === incident.assigned_to
  // Whether to mount the AI review UI at all. Mirrors the server actions' own
  // checks — the row rule above, the ci_review switch (modeAllows) and the
  // reports-sa classification edit axis (assertCanEditCi's requireSectionEdit) —
  // so a page the viewer can't review paints no "Checking grammar…" box and
  // fires no review call. A hint, not the gate — the actions still decide. The
  // helper never redirects/throws and fails CLOSED, so the CI still renders.
  const aiReviewHint = canReviewAi && (await reviewHint('ci_review'))

  const readable = (url: string | null): url is string => url !== null
  const photoUrls = incident.photo_urls.map((p) => photoHref(p)).filter(readable)
  const videoUrls = (incident.video_urls ?? []).map((p) => photoHref(p, 'videos')).filter(readable)
  const cctvFormUrl = photoHref(incident.cctv_form_url)

  return (
    <>
      <BreadcrumbName value={id} label={incident.detachments?.name ?? 'Report'} />
      <ReportTextProvider initialRev={Number(incident.narrative_rev ?? 0)} initialValues={pickNarrativeValues(incident, CI_NARRATIVE_FIELDS)}>
        <NarrativeHistoryProvider kind="ci" reportId={incident.id} enabled={aiReviewHint}>
          <CriticalIncidentDetail
            incident={incident}
            photoUrls={photoUrls}
            videoUrls={videoUrls}
            cctvFormUrl={cctvFormUrl}
            canEdit={canEdit}
            initialEditing={canEdit && edit === '1'}
            canResolve={canResolve}
            isAdmin={isAdmin}
            isSa={roles.includes('sa')}
            isSuperAdmin={isSuperAdmin}
            notificationEmails={notifData?.emails ?? ''}
            notificationCc={(notifData as { cc_emails?: string } | null)?.cc_emails ?? ''}
            notificationBcc={(notifData as { bcc_emails?: string } | null)?.bcc_emails ?? ''}
            alwaysToRecipients={autoRecipients.to}
            clientRecipients={clientRecipients}
            autoRecipientData={isAdmin ? { detachmentEmail: autoRecipients.detachmentEmail, clientRecipients: autoRecipients.clientRecipients, clientCc: autoRecipients.clientCc, clientBcc: autoRecipients.clientBcc, saOps: autoRecipients.saOps, invalid: autoRecipients.invalid, bounced: autoRecipients.bounced, bounceCheckFailed: autoRecipients.bounceCheckFailed } : undefined}
            recipientPrefs={isAdmin ? recipientPrefs : undefined}
            recipientFixLinks={isAdmin ? recipientFixLinks : undefined}
            lastEmailedByName={lastEmailedByName}
            lastEmailError={incident.last_email_error}
            userId={user.id}
            shareLinkLive={shareLinkLive}
            assignableUsers={assignableUsers}
            uirsBefore={uirsBefore}
            nowMs={getRequestNow()}
            aiReviewHint={aiReviewHint}
            showSaCoaching={showSaCoaching}
            nudgeStatus={nudgeStatus}
          />
        </NarrativeHistoryProvider>
      </ReportTextProvider>
    </>
  )
}
