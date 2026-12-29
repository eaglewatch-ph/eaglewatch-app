// app/dashboard/admin/deployment/guard-request/[id]/page.tsx
//
// Admin detail page for a single Guard Request. Server-rendered shell with
// a DetailHeader (client: the guard's name as the h1 + the status actions), a main column with read-only
// fields + the live decision-support panels, and an ActivitySidebar with
// the audit timeline.
//
// The "Recommendations & votes" section embeds CoguardsModal (embedded mode)
// for ALL request types: for admins it shows the filing supervisor's
// recommendation block + the named co-guard list (Track C unified the former
// standalone "Supervisor recommendation" section into this one panel).
// Request fetch + audit fetch run in Promise.all (independent).

import { photoHref } from '@/lib/storage/media-href'
import { headers } from 'next/headers'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Panel } from '@/components/ui/panel'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import { BackLink } from '@/components/nav/BackLink'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import DetailHeader from './DetailHeader'
import ActivitySidebar from './ActivitySidebar'
import CommentThread, { type CommentRow } from './CommentThread'
import DetachmentDetailsPanel from '@/components/guard-requests/forms/shared/DetachmentDetailsPanel'
import GuardDetailsPanel from '@/components/guard-requests/forms/shared/GuardDetailsPanel'
import RecruitBenefitBlock from '@/components/guard-requests/forms/shared/RecruitBenefitBlock'
import CoguardsModal from '@/components/guard-requests/forms/shared/CoguardsModal'
import TrainingEligibilityWarning from '@/components/training/TrainingEligibilityWarning'
import {
  REQUEST_TYPE_LABEL,
  type RequestType,
  type RequestStatus,
} from '@/lib/guard-requests/types'
import { requestGuardNameForTitle } from '@/lib/page-titles'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ReactNode } from 'react'
import { loadProfileNames } from '@/lib/profiles/profile-names'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await requestGuardNameForTitle(id)
  return { title: name ? `Request — ${name}` : 'Guard Request' }
}


const STATUS_LABELS: Record<RequestStatus, string> = {
  pending: 'Pending',
  flagged: 'Flagged',
  cancelled: 'Cancelled',
  approved: 'Approved',
}


// A `date` column ("2026-12-20") or a timestamp, printed on the Manila calendar (never the server's own zone).
function DateValue({ value }: { value: string | null | undefined }) {
  if (!value) return <>—</>
  return value.length === 10 ? <PhtDate ymd={value} /> : <PhtDate instant={value} />
}

function PageFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <BackLink href="/dashboard/admin/deployment/guard-request">Back to queue</BackLink>
      <PageHeading title={title} />
      {children}
    </div>
  )
}

export default async function RequestDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ action?: 'approve' | 'flag' | 'cancel' | 'unflag' }>
}) {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded down (never
  // re-derived in a child). approveRequest / flagRequest / unflagRequest /
  // cancelRequest / materializeNow / postComment all pair their role gate with
  // requireSectionEdit('deployment'); a read-only-deployment admin gets the
  // whole action row and the comment composer disabled instead of buttons that
  // fail on click. requireAdmin() above means every viewer is an admin, so
  // canEditSection is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const { id } = await params
  const sp = await searchParams

  // A malformed id would make Postgres reject the read (a Retry that can never work): it reads as a missing request, same as an unknown id.
  const missing = (
    <PageFrame title="Request not found">
      <p className="text-sm text-muted-foreground">This request does not exist or was removed.</p>
    </PageFrame>
  )
  if (!isUuid(id)) return missing

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // Parallelize request fetch + audit fetch + comments + current user —
  // all independent queries. Comment author names are resolved by id below
  // (guard_request_comments.author_id references auth.users, not profiles, so a
  // profiles embed has no relationship); user identity is needed to decide if the composer
  // renders (filing supervisor OR admin can post — admin is implied here
  // since requireAdmin ran).
  const [reqRes, auditRes, commentsRes, authUser] = await Promise.all([
    sb
      .from('guard_requests')
      .select('*, employees!subject_guard_id(full_name, guard_code), detachments!detachment_id(name, area)')
      .eq('id', id)
      .maybeSingle(),
    sb
      .from('guard_request_audit')
      .select('from_status, to_status, actor_id, actor_role, reason, occurred_at')
      .eq('request_id', id)
      .order('occurred_at', { ascending: true }),
    sb
      .from('guard_request_comments')
      .select('id, author_id, author_role, body, created_at')
      .eq('request_id', id)
      .order('created_at', { ascending: true }),
    getAuthUser(),
  ])

  // A failed read is not a missing request: an RLS or network error must not tell the admin the request is gone.
  if (reqRes.error) {
    console.error('[guard-request-detail] request read failed', reqRes.error)
    return (
      <PageFrame title="Guard request">
        <LoadFailedAlert what="this request" />
      </PageFrame>
    )
  }
  const req = reqRes.data
  if (!req) return missing
  const letterLink = photoHref(req.request_letter_url)
  const ticketLink = photoHref(req.proof_ticket_url)

  // Project the comments + author names into the shape CommentThread expects.
  // profiles.id is the auth user id, so author_id resolves directly.
  type CommentJoin = {
    id: string
    author_id: string
    author_role: 'supervisor' | 'admin'
    body: string
    created_at: string
  }
  if (commentsRes.error) console.error('[guard-request-detail] comments read failed', commentsRes.error)
  const commentRows = (commentsRes.data ?? []) as CommentJoin[]
  const authorNames = await loadProfileNames(sb, commentRows.map((c) => c.author_id))
  // Audit actors: the activity list prints WHO acted, not just the role (#2324: a "System" row whose actor_id is the filer who caused it). Same lookup as the comment authors.
  if (auditRes.error) console.error('[guard-request-detail] audit read failed', auditRes.error)
  const auditRows = auditRes.data ?? []
  const actorNames = await loadProfileNames(sb, auditRows.map((a: { actor_id: string | null }) => a.actor_id))
  const audit = auditRows.map((a: { actor_id: string | null }) => ({ ...a, actor_name: a.actor_id ? actorNames.get(a.actor_id) ?? null : null }))
  const comments: CommentRow[] = commentRows.map((c) => ({
    id: c.id,
    author_id: c.author_id,
    author_role: c.author_role,
    body: c.body,
    created_at: c.created_at,
    author_name: authorNames.get(c.author_id) ?? null,
  }))

  // requireAdmin() above guarantees the viewer is an admin, so they can
  // always post. The flag exists so future supervisor consumers of this
  // component can pass false when the viewer isn't the filing supervisor.
  // postComment is gated on requireSectionEdit('deployment') too, so a
  // read-only classification loses the composer as well as the action buttons.
  const viewerId = authUser?.id ?? null
  const canPost = viewerId !== null && canEdit && !commentsRes.error  // admin (via requireAdmin) — or filing supervisor in a future use site.

  // Fire-and-forget: record this admin's view of the request to the
  // access log. No await — render time should not depend on the
  // insert. We pull user-agent from request headers since the page is
  // a server component. No write-time dedup; see migration
  // 20260518101400 for the rationale (append-only, rollup later if the
  // table grows past nuisance level).
  if (viewerId) {
    void (async () => {
      try {
        const h = await headers()
        const ua = h.get('user-agent')
        await sb.from('guard_request_access_log').insert({
          request_id: id,
          viewer_id: viewerId,
          user_agent: ua,
        })
      } catch {
        // Swallow — never break the page render on an audit insert.
      }
    })()
  }

  // Label for the Recents tracker. Uses guard name + request type so the
  // launchpad recents list shows something humans can recognize (UUIDs are
  // worthless for recall). Falls back to a typed-only label if the join
  // didn't return a guard name for some reason.
  const recentLabel = req.employees?.full_name
    ? `${REQUEST_TYPE_LABEL[req.request_type as RequestType]} — ${req.employees.full_name}`
    : REQUEST_TYPE_LABEL[req.request_type as RequestType]

  // "Start now" is only meaningful when the approved row is due (start_date
  // <= today PHT) and the overnight job hasn't started it yet. Computed once here (server) and passed down as a plain boolean —
  // DetailHeader used to recompute "today" itself on the client, which can
  // disagree with the server's PHT date and fail hydration.
  const canMaterialize =
    req.status === 'approved' &&
    !req.materialized_movement_id &&
    typeof req.start_date === 'string' &&
    req.start_date <= getRequestTodayPHT()
  // Server "now" for CommentThread / CoguardsModal relative timestamps —
  // computed once here rather than read from the clock in those client
  // components during render.
  const nowMs = getRequestNow()

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <BreadcrumbName value={id} label={req.employees?.full_name} />
      <span data-recent-label={recentLabel} className="hidden" aria-hidden="true" />
      <DetailHeader request={req} initialAction={sp.action ?? null} canEdit={canEdit} canMaterialize={canMaterialize} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_280px]">
        <main className="space-y-4">
          {/* Section 1 — Request fields (read-only) */}
          <Panel title="Request details">
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <Field label="Type" value={REQUEST_TYPE_LABEL[req.request_type as RequestType]} />
              <Field label="Status" value={STATUS_LABELS[req.status as RequestStatus]} />
              <Field label="Start date" value={<DateValue value={req.start_date} />} />
              <Field
                label="End date"
                value={req.request_type === 'transfer' ? '— (transfer)' : <DateValue value={req.end_date} />}
              />
              <Field label="Date submitted" value={<DateValue value={req.date_submitted} />} />
              <Field label="Detachment" value={req.detachments?.name ?? '—'} />
              {req.location_during_leave && (
                <Field
                  label="Location during leave"
                  value={req.location_during_leave}
                  full
                />
              )}
              {req.reason && (
                <Field label="Reason" value={req.reason} full />
              )}
            </dl>
          </Panel>

          {/* Section 2 — Detachment Details (live recomputation) */}
          <DetachmentDetailsPanel
            detachmentId={req.detachment_id}
            startDate={req.start_date}
            endDate={req.end_date ?? req.start_date}
            subjectGuardId={req.subject_guard_id}
            hideProjection={req.request_type === 'transfer'}
          />

          {/* Comments — placed between Detachment Details and Guard Details
              so reviewers see context (the impact of the request) before
              the conversation, and the conversation sits above the
              recommendation block they're about to weigh in on. */}
          <CommentThread
            requestId={req.id}
            comments={comments}
            canPost={canPost}
            loadFailed={Boolean(commentsRes.error)}
            cannotPostReason={
              !canEdit
                ? 'Read-only access for your classification — you can read the thread but not post.'
                : undefined
            }
            nowMs={nowMs}
          />

          {/* Section 3 — Guard Details */}
          <div className="space-y-3">
            <GuardDetailsPanel guardId={req.subject_guard_id} requestType={req.request_type} />
            {/* Vacation Leave only: it is the one form that collects the benefit (the swap,
                consecutive and transfer forms never show or submit it). */}
            {req.request_type === 'vacation_leave' && (
              <RecruitBenefitBlock>
                <div className="text-sm text-foreground">
                  {req.unused_recruit_benefit ?? '—'}
                </div>
              </RecruitBenefitBlock>
            )}
          </div>

          {/* A transfer approval is a decision to keep deploying this guard,
              just at a different detachment — so the training gap belongs
              here too, not only on the Assignment Order form. Other request
              types (leave, swap, consecutive day-off) don't change the
              guard's post, so the warning stays transfer-only. */}
          {req.request_type === 'transfer' && req.subject_guard_id && (
            <TrainingEligibilityWarning
              guardId={req.subject_guard_id}
              guardName={req.employees?.full_name ?? 'This guard'}
              advisoryClause="the transfer can still be approved"
            />
          )}

          {/* Recommendations & votes — the supervisor recommendation (admin
              sees name + reason/remarks) + co-guard agreement (swap/consec).
              Rendered for ALL request types so the supervisor block always
              shows; the embedded modal handles the no-co-guard case. */}
          <Panel title="Recommendations & votes">
            {/* Embedded mode: no `onClose` — passing a function from this
                Server Component to the Client modal is an RSC violation that
                crashes at render. Embedded mode never calls it. */}
            <CoguardsModal
              requestId={req.id}
              requestType={req.request_type as RequestType}
              open
              embedded
              nowMs={nowMs}
            />
          </Panel>

          {/* Attachments */}
          <Panel title="Attachments">
            <ul className="space-y-1 text-sm">
              {letterLink ? (
                <li>
                  <a
                    href={letterLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}
                  >
                    View request letter
                  </a>
                </li>
              ) : (
                <li className="text-muted-foreground">No request letter attached.</li>
              )}
              {ticketLink ? (
                <li>
                  <a
                    href={ticketLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}
                  >
                    View return-ticket proof
                  </a>
                </li>
              ) : (
                req.request_type === 'vacation_leave' && (
                  <li className="text-muted-foreground">No return-ticket proof attached.</li>
                )
              )}
            </ul>
          </Panel>
        </main>

        <ActivitySidebar request={req} audit={audit} auditFailed={Boolean(auditRes.error)} />
      </div>
    </div>
  )
}

function Field({ label, value, full }: { label: string; value: ReactNode; full?: boolean }) {
  return (
    <div className={full ? 'sm:col-span-2' : ''}>
      <dt className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="whitespace-pre-wrap break-words text-sm text-foreground">{value}</dd>
    </div>
  )
}
