'use server'
import { after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit, requireSectionEdit } from '@/lib/admin-rbac/require'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate } from '@/lib/rate-limit/wrap'
import {
  isAllowedInquiryTransition, isAllowedApplicationTransition, TRANSITIONS_REQUIRING_REASON,
  type InquiryStatus, type ApplicationStatus,
} from '@/lib/website-leads/transitions'
import { decideUndo, decideRewind } from '@/lib/website-leads/undo'
import { notifyApplicantOnStatusChange } from '@/lib/website-leads/applicant-comms'
import { isMilestoneStatus } from '@/lib/website-leads/applicant-comms-content'
import type { StatusHistoryEntry } from '@/lib/website-leads/types'
import { matchClientByName } from '@/lib/website-leads/client-match'
import { isReservedSpClientName } from '@/lib/sa-inspections/visit-fields'
import { isInquiryConverted, isClientScaffolded } from '@/lib/website-leads/conversion'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { isPathUnderScope } from '@/lib/storage/path-scope'
import { readSurvey, markSurveyScheduled, clearSurvey } from '@/lib/website-leads/survey'
import {
  computeProposalPricing,
  parseRateParam,
  parseGuardsParam,
  stampProposalSent,
  slugifyCompany,
} from '@/lib/website-leads/proposal'
import { renderProposalPdfBuffer } from '@/lib/website-leads/render-proposal'
import { ProposalContactConfigError, proposalContactMobile, proposalReplyTo } from '@/lib/website-leads/proposal-contact'
import { getProposalSignatory } from '@/lib/website-leads/proposal-signatory-server'
import { proposalEmail } from '@/lib/website-leads/emails'
import { sendEmail } from '@/lib/notifications/email'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { todayPHT } from '@/lib/datetime/pht'

// `claimed` is set by the transition path when the acting admin auto-assigned
// an unassigned lead to themselves, so the UI can say so. Optional, so every
// other action still returns a bare `{ ok: true }`.
// `trashId` rides back from deleteLead so the toast can offer a one-click
// restore without the caller having to go hunting in the Trash for the row.
type Result = { ok: true; claimed?: boolean; trashId?: string } | { ok: false; error: string }

async function appendHistoryAndTransition(
  table: 'website_inquiries' | 'website_applications',
  id: string, from: string, to: string, reason: string | undefined,
  validate: (f: any, t: any) => boolean,
): Promise<Result> {
  const gate = await requireAdminSectionEdit('website-leads', 'change lead status')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId, resourceType: table, resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }
  if (!validate(from, to)) return { ok: false, error: `Cannot move from ${from} to ${to}.` }
  if (TRANSITIONS_REQUIRING_REASON.has(to) && !reason?.trim()) {
    return { ok: false, error: `A reason is required to mark this lead ${to}.` }
  }

  const supabase = await createClient()
  const access = await getAdminAccess()
  const actor = access?.userId ?? null

  // Read current meta, append a history entry (optimistic lock on status=from).
  const { data: row, error: readErr } = await (supabase as any)
    .from(table).select('meta, assigned_to').eq('id', id).eq('status', from).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Lead is no longer in the expected state (refresh).' }

  const meta = (row.meta ?? {}) as Record<string, unknown>
  const history = (Array.isArray(meta.status_history) ? meta.status_history : []) as StatusHistoryEntry[]
  const entry: StatusHistoryEntry = { actor, from, to, reason: reason?.trim() ?? null, at: new Date().toISOString() }

  // Auto-assign on first touch: whoever moves an UNASSIGNED lead claims it.
  // Only ever fills a null — an existing assignee is never reassigned, so one
  // admin advancing another's lead doesn't silently steal it. Written in the
  // same UPDATE as the status change so the claim can't half-apply, and stamped
  // into meta so the audit trail distinguishes it from a manual assignment.
  const claimed = actor != null && row.assigned_to == null
  const patch: Record<string, unknown> = {
    status: to,
    meta: {
      ...meta,
      status_history: [...history, entry],
      ...(claimed ? { auto_assigned: { user_id: actor, at: entry.at, on: `${from}->${to}` } } : {}),
    },
  }
  if (claimed) patch.assigned_to = actor

  const { data: updated, error: updErr } = await (supabase as any)
    .from(table)
    .update(patch)
    .eq('id', id).eq('status', from).select('id')
  if (updErr) return { ok: false, error: updErr.message }
  if (!updated || updated.length === 0) return { ok: false, error: 'Concurrent update — refresh and retry.' }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, claimed }
}

export async function updateInquiryStatus(id: string, from: InquiryStatus, to: InquiryStatus, reason?: string): Promise<Result> {
  return appendHistoryAndTransition('website_inquiries', id, from, to, reason, isAllowedInquiryTransition)
}
export async function updateApplicationStatus(id: string, from: ApplicationStatus, to: ApplicationStatus, reason?: string): Promise<Result> {
  const res = await appendHistoryAndTransition('website_applications', id, from, to, reason, isAllowedApplicationTransition)
  if (res.ok && isMilestoneStatus(to)) {
    // Use next/server `after` so the notification runs post-response on Vercel,
    // never blocking the admin's action result and never at risk of lambda freeze.
    after(() => notifyApplicantOnStatusChange({ applicationId: id, to }))
  }
  return res
}

/**
 * Take back the most recent status change (misclick recovery).
 *
 * Deliberately does NOT go through appendHistoryAndTransition: both funnels are
 * forward-only by design, so the undo is a separate, bounded path rather than a
 * backwards edge in the state machine. The rules live in lib/website-leads/undo.ts
 * and are re-evaluated here from the row itself — the drawer's copy of them only
 * decides whether to draw a button.
 *
 * Never notifies the applicant: an undo is a correction, not a milestone.
 */
export async function revertLastStatusChange(
  table: 'website_inquiries' | 'website_applications',
  id: string,
): Promise<Result> {
  const gate = await requireSectionEdit('website-leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId, resourceType: table, resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  const supabase = await createClient()
  const access = await getAdminAccess()
  const actor = access?.userId ?? null

  const { data: row, error: readErr } = await (supabase as any)
    .from(table).select('status, meta, assigned_to').eq('id', id).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Lead not found (refresh).' }

  const meta = (row.meta ?? {}) as Record<string, unknown>
  const history = (Array.isArray(meta.status_history) ? meta.status_history : []) as StatusHistoryEntry[]

  const decision = decideUndo({
    table,
    status: row.status as string,
    history,
    converted: table === 'website_inquiries'
      ? isInquiryConverted(meta)
      : meta.hired_employee_id != null,
    viewerId: actor,
    canOverride: !!access && (access.isSuperAdmin || access.isDepartmentManager),
    nowMs: Date.now(),
  })
  if (!decision.ok) return { ok: false, error: decision.reason }

  const last = history[history.length - 1]
  const entry: StatusHistoryEntry = {
    actor,
    from: decision.from,
    to: decision.to,
    reason: 'Undo — took back the previous status change.',
    at: new Date().toISOString(),
    undo: true,
  }

  // Release the auto-assign claim the undone transition made, so taking back a
  // first touch leaves the lead exactly as it was found. Only when the claim is
  // still that one and nobody has reassigned since — never steals a lead away
  // from an admin who was assigned it deliberately.
  const claim = meta.auto_assigned as { user_id?: string; on?: string } | undefined
  const releaseClaim = !!claim
    && claim.on === `${last.from}->${last.to}`
    && row.assigned_to != null
    && row.assigned_to === claim.user_id

  const nextMeta: Record<string, unknown> = { ...meta, status_history: [...history, entry] }
  if (releaseClaim) delete nextMeta.auto_assigned

  const patch: Record<string, unknown> = { status: decision.to, meta: nextMeta }
  if (releaseClaim) patch.assigned_to = null

  // Optimistic lock on the status we decided from.
  const { data: updated, error: updErr } = await (supabase as any)
    .from(table).update(patch).eq('id', id).eq('status', decision.from).select('id')
  if (updErr) return { ok: false, error: updErr.message }
  if (!updated || updated.length === 0) return { ok: false, error: 'Concurrent update — refresh and retry.' }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

/**
 * Step a lead back to any earlier status it has actually held (Super Admin /
 * Dept Manager only — the same tier that can already edit and delete a lead).
 *
 * The wider sibling of revertLastStatusChange: no time limit, more than one
 * step. Same hard stops — never past a conversion, never notifies the applicant
 * — and it writes a `rewind: true` history entry, which is what keeps the
 * ordinary Undo button from offering to undo it straight back again.
 */
export async function rewindStatus(
  table: 'website_inquiries' | 'website_applications',
  id: string,
  to: string,
): Promise<Result> {
  const gate = await requireSectionEdit('website-leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId, resourceType: table, resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  const access = await getAdminAccess()
  const actor = access?.userId ?? null
  const canManage = !!access && (access.isSuperAdmin || access.isDepartmentManager)

  const supabase = await createClient()
  const { data: row, error: readErr } = await (supabase as any)
    .from(table).select('status, meta').eq('id', id).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Lead not found (refresh).' }

  const meta = (row.meta ?? {}) as Record<string, unknown>
  const history = (Array.isArray(meta.status_history) ? meta.status_history : []) as StatusHistoryEntry[]

  const decision = decideRewind({
    table,
    status: row.status as string,
    to,
    history,
    converted: table === 'website_inquiries'
      ? isInquiryConverted(meta)
      : meta.hired_employee_id != null,
    canManage,
  })
  if (!decision.ok) return { ok: false, error: decision.reason }

  const entry: StatusHistoryEntry = {
    actor,
    from: row.status as string,
    to: decision.to,
    reason: `Rewound to ${decision.to}.`,
    at: new Date().toISOString(),
    rewind: true,
  }

  const { data: updated, error: updErr } = await (supabase as any)
    .from(table)
    .update({ status: decision.to, meta: { ...meta, status_history: [...history, entry] } })
    .eq('id', id).eq('status', row.status).select('id')
  if (updErr) return { ok: false, error: updErr.message }
  if (!updated || updated.length === 0) return { ok: false, error: 'Concurrent update — refresh and retry.' }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

export async function assignLead(table: 'website_inquiries' | 'website_applications', id: string, userId: string | null): Promise<Result> {
  const gate = await requireAdminSectionEdit('website-leads', 'assign leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId, resourceType: table, resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }
  const supabase = await createClient()
  const { data: prior } = await (supabase as any).from(table).select('assigned_to').eq('id', id).maybeSingle()
  const previousAssignee = (prior?.assigned_to as string | null) ?? null
  const { data: updated, error } = await (supabase as any).from(table).update({ assigned_to: userId }).eq('id', id).select('id')
  if (error) return { ok: false, error: error.message }
  // A denied or missed UPDATE matches 0 rows with NO error, so the notify +
  // email fan-out below must not fire on it — a bare `if (error)` would tell the
  // assignee they own a lead that was never actually re-assigned. Same
  // .select('id') guard the sibling writers here use (updateLeadDetails,
  // appendHistoryAndTransition, revertLastStatusChange, rewindStatus).
  if (!updated || updated.length === 0) return { ok: false, error: 'Lead not found (refresh).' }

  // Notify the new assignee only when the assignment actually changed — skips
  // re-assign-to-same no-ops and avoids a misleading notice when a concurrent
  // write already moved the lead to someone else.
  if (userId && userId !== previousAssignee) {
    // Registry-routed via the `assignee` contextual target (PR3). skip →
    // Settings disabled the kind; legacy → registry not routing (kill-switch /
    // retain) → same single-insert behavior as before.
    try {
      const dispatch = await resolveDispatch('personal', 'website.lead_assigned', { assigneeUserId: userId }, 'website-leads')
      if (dispatch.mode !== 'skip') {
        const recipientIds = dispatch.mode === 'registry' ? dispatch.recipientIds : [userId]
        const leadKind = table === 'website_applications' ? 'application' : 'inquiry'
        const labelCol = table === 'website_applications' ? 'full_name' : 'company'
        const { data: leadRow } = await (supabase as any).from(table).select(labelCol).eq('id', id).maybeSingle()
        const leadLabel = (leadRow?.[labelCol] as string | null) ?? null
        const admin = createAdminClient()
        const { error: notifErr } = await (admin as any).from('notifications').insert(
          recipientIds.map((rid: string) => ({
            recipient_id: rid,
            kind: 'website.lead_assigned',
            payload: { leadKind, leadId: id, leadLabel },
          })),
        )
        if (notifErr) console.error('[website-leads] assignee notify insert failed', { error: notifErr })

        // Email leg — only when the owner turned the email channel on in
        // Settings (seeded channels are in_app-only, so this is opt-in).
        const meta = await getNotificationMeta('personal', 'website.lead_assigned')
        if (meta.channels.includes('email')) {
          const { data: people } = await (admin as any).from('profiles').select('id, email').in('id', recipientIds)
          const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
          const kindLabel = leadKind === 'application' ? 'Application' : 'Inquiry'
          const subject = `A website lead was assigned to you — ${kindLabel}${leadLabel ? `: ${leadLabel}` : ''}`
          const html = `<p>A website lead was assigned to you.</p><p><strong>${kindLabel}</strong>${leadLabel ? `: ${leadLabel}` : ''}</p><p><a href="${appUrl}/dashboard/admin/website-leads">Open Website Leads</a></p>`
          for (const p of ((people ?? []) as { id: string; email: string | null }[])) {
            if (!p.email) continue
            void sendEmail({ to: p.email, subject, html, log: { source: 'personal', kind: 'website.lead_assigned', resourceType: table, resourceId: id } })
          }
        }
      }
    } catch (e) {
      console.error('[website-leads] assignee notify failed', e)
    }
  }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

export async function emailProposal(
  id: string,
  opts?: { rate?: string | null; guards?: string | null },
): Promise<{ ok: true; sentAt: string } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('website-leads', 'email proposals to leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('proposal_email', `user:${gate.access.userId}`, { userId: gate.access.userId, resourceType: 'website_inquiries', resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  // Early flag check — avoid wasted PDF render if email is not configured
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true' || !process.env.RESEND_API_KEY) {
    return { ok: false, error: 'Email sending is not enabled on this server. Ask the system administrator to enable email notifications.' }
  }

  const supabase = await createClient()
  const { data: inquiry, error: loadErr } = await (supabase as any)
    .from('website_inquiries')
    .select('company, contact_person, email, num_guards, site_details, meta')
    .eq('id', id)
    .maybeSingle()

  if (loadErr) return { ok: false, error: 'Could not load the inquiry.' }
  if (!inquiry) return { ok: false, error: 'Inquiry not found.' }

  if (!inquiry.email || !(inquiry.email as string).trim()) {
    return { ok: false, error: 'This inquiry has no email address on file.' }
  }

  const pricing = computeProposalPricing({
    ratePerGuard: parseRateParam(opts?.rate ?? null),
    guards: parseGuardsParam(opts?.guards ?? null, inquiry.num_guards),
  })

  // The reply-to inbox and the business mobile come from env (no built-in fallback): report a missing one, send nothing.
  let replyTo: string[]
  try {
    replyTo = proposalReplyTo()
    proposalContactMobile()
  } catch (e) {
    // raw-db-error-ok: ProposalContactConfigError is our own fixed sentence naming the missing env var (no value, no db error)
    if (e instanceof ProposalContactConfigError) return { ok: false, error: e.message }
    throw e
  }

  const signatory = await getProposalSignatory()

  const buffer = await renderProposalPdfBuffer({
    inquiry: {
      company: inquiry.company,
      contact_person: inquiry.contact_person,
      num_guards: inquiry.num_guards,
      site_details: inquiry.site_details,
    },
    pricing,
    generatedAt: new Date().toISOString(),
    signatory,
  })
  const content = buffer.toString('base64')

  const { subject, html } = proposalEmail({
    company: inquiry.company,
    contactPerson: inquiry.contact_person,
    signatory,
  })

  const slug = slugifyCompany(inquiry.company as string | null)
  const filename = `proposal-${slug}.pdf`

  const result = await sendEmail({
    to: (inquiry.email as string).trim(),
    subject,
    html,
    attachments: [{ filename, content }],
    replyTo,
    log: { source: 'website', kind: 'website.proposal_sent', resourceType: 'website_inquiries', resourceId: id },
  })

  // Surface Resend / flag errors to the caller — do NOT swallow
  if (!result.ok) return { ok: false, error: result.error }

  const sentAt = new Date().toISOString()

  // Stamp meta breadcrumb — if this update errors, log and continue
  // (the email DID send; a breadcrumb failure is non-fatal)
  try {
    const meta = (inquiry.meta ?? {}) as Record<string, unknown>
    const newMeta = stampProposalSent(meta, sentAt)
    const { error: updateErr } = await (supabase as any)
      .from('website_inquiries')
      .update({ meta: newMeta })
      .eq('id', id)
    if (updateErr) {
      console.error('[website-leads/emailProposal] meta breadcrumb update failed', { error: updateErr })
    }
  } catch (e) {
    console.error('[website-leads/emailProposal] meta breadcrumb failed', e)
  }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, sentAt }
}

/** Bulk find-or-create CLIENTS for selected `won` inquiries (client scaffold).
 *  Stamps meta.client_scaffold (NOT meta.converted — detachment creation stays
 *  the per-inquiry guided flow). Idempotent: skips already-converted /
 *  already-scaffolded / non-won / company-less rows. Reports matched vs created. */
export async function bulkScaffoldClients(
  ids: string[],
): Promise<{ ok: true; matched: number; created: number; skipped: number } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('website-leads', 'bulk-create clients from leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: 'website_inquiries', resourceId: 'bulk-scaffold',
  })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  const cleanIds = [...new Set((ids ?? []).filter((x) => typeof x === 'string' && x))]
  if (cleanIds.length === 0) return { ok: false, error: 'No inquiries selected.' }

  const supabase = await createClient()
  // Use selectInChunks to avoid stuffing 100+ UUIDs into a single .in() URL
  // (CLAUDE.md hard rule: Vercel silently truncates URLs with 100+ UUIDs).
  // Wrapped so a read failure surfaces a clean discriminated error (invariant #7)
  // rather than bubbling an exception out of the server action.
  let inqs: { id: string; company: string | null; status: string; meta: Record<string, unknown> | null }[]
  try {
    inqs = await selectInChunks<{ id: string; company: string | null; status: string; meta: Record<string, unknown> | null }>(
      cleanIds,
      (chunk) => (supabase as any).from('website_inquiries').select('id, company, status, meta').in('id', chunk),
      50,
    )
  } catch {
    return { ok: false, error: 'Could not load the selected inquiries — please retry.' }
  }

  // Keyset-paged by id (h18: a plain select stops at 1,000 rows, so a match beyond the first page would be missed and a duplicate client created).
  // Offset paging is not used: a client deleted from an earlier page between reads shifts the later rows up and one is never seen.
  // An unreadable client list must not look like "no clients yet" either: any page error fails the run, or every lead would create a duplicate company.
  const existingClients: { id: string; name: string }[] = []
  for (let lastId: string | null = null; ; ) {
    let q = (supabase as any).from('clients').select('id, name').order('id', { ascending: true }).limit(1000)
    if (lastId !== null) q = q.gt('id', lastId)
    const { data: page, error: pageErr, status: pageStatus } = await q as { data: unknown; error: unknown; status?: number }
    // A request that got no response comes back as { data: null, error: null, status: 0 }: that is not an empty final page, or every lead would create a duplicate.
    if (pageErr || pageStatus === 0 || !Array.isArray(page)) return { ok: false, error: 'Could not load the existing clients — please retry.' }
    const rows = page as { id: string; name: string }[]
    existingClients.push(...rows)
    if (rows.length < 1000) break
    lastId = rows[rows.length - 1].id
  }

  let matched = 0, created = 0, skipped = 0
  const stopMsg = 'The run was stopped because an inquiry could not be updated. Refresh and check which clients were created.'

  for (const inq of inqs as any[]) {
    const meta = (inq.meta ?? {}) as Record<string, unknown>
    if (inq.status !== 'won' || isInquiryConverted(meta) || isClientScaffolded(meta)) { skipped++; continue }
    const company = (inq.company ?? '').trim()
    if (!company) { skipped++; continue }

    const found = matchClientByName(existingClients, company)
    // A new client with a reserved SP name is never created here (match-only); the RPC refuses it too.
    if (!found && isReservedSpClientName(company)) { skipped++; continue }

    // Link or create + stamp in ONE database transaction (#2798): the function checks the Website Leads edit right, locks the inquiry (won, not yet scaffolded),
    // inserts a name-only client or links the matched one, and stamps meta.client_scaffold. No service-role write and no window between a check and the write.
    const { data: clientId, error: rpcErr, status: rpcStatus } = await (supabase as any).rpc('website_leads_scaffold_client',
      found ? { p_inquiry_id: inq.id, p_client_id: found.id } : { p_inquiry_id: inq.id, p_name: company }) as { data: unknown; error: { code?: string; message?: string } | null; status?: number }
    if (rpcErr) {
      const msg = typeof rpcErr.message === 'string' ? rpcErr.message : ''
      if (rpcErr.code === '42501') {
        return { ok: false, error: 'Could not confirm your Website Leads edit access, so no more clients were created. Refresh and check which clients were created.' }
      }
      // reserved SP name, or a name/client that is not the locked inquiry's company (R6-B1): skip this lead, the rest of the run is unaffected
      if (msg.includes('website_lead_reserved_name') || msg.includes('website_lead_name_mismatch')) { skipped++; continue }
      if (msg.includes('website_lead_not_open')) {
        return { ok: false, error: 'This lead was already handled (or is no longer won) by someone else, so the run was stopped. Refresh and check which clients were created.' }
      }
      console.error('[bulkScaffoldClients] scaffold rpc failed', { inquiryId: inq.id, code: rpcErr.code })
      return { ok: false, error: stopMsg }
    }
    // No response (status 0) or no id back is an unknown outcome, not a success: stop rather than count it.
    if (rpcStatus === 0 || typeof clientId !== 'string' || !clientId) return { ok: false, error: stopMsg }
    if (found) matched++
    else {
      created++
      existingClients.push({ id: clientId, name: company }) // so same-name rows in this batch match the new one
    }
  }

  return { ok: true, matched, created, skipped }
}


/** Schedule (or reschedule) a site survey for an inquiry → stamps meta.survey. */
export async function scheduleSurvey(id: string, args: { date: string; note: string | null }): Promise<Result> {
  const gate = await requireAdminSectionEdit('website-leads', 'schedule site surveys')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: 'website_inquiries', resourceId: id,
  })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  const date = (args.date ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'Pick a valid date.' }
  if (date < todayPHT()) return { ok: false, error: 'Survey date cannot be in the past.' }

  const supabase = await createClient()
  const { data: row, error: readErr } = await (supabase as any)
    .from('website_inquiries').select('meta').eq('id', id).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Inquiry not found (refresh).' }

  const next = markSurveyScheduled(row.meta, { date, note: args.note?.trim() || null, at: new Date().toISOString(), by: gate.access.userId })
  const { error: updErr } = await (supabase as any).from('website_inquiries').update({ meta: next }).eq('id', id)
  if (updErr) return { ok: false, error: updErr.message }
  return { ok: true }
}

/** Cancel a scheduled site survey → clears meta.survey + reminder stamp. */
export async function cancelSurvey(id: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('website-leads', 'cancel site surveys')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: 'website_inquiries', resourceId: id,
  })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }

  const supabase = await createClient()
  const { data: row, error: readErr } = await (supabase as any)
    .from('website_inquiries').select('meta').eq('id', id).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Inquiry not found (refresh).' }

  const next = clearSurvey(row.meta)
  const { error: updErr } = await (supabase as any).from('website_inquiries').update({ meta: next }).eq('id', id)
  if (updErr) return { ok: false, error: updErr.message }
  return { ok: true }
}

// ── Lead management (Super Admin / Department Manager only) ─────────────────
//
// Editing contact details and deleting leads are deliberately gated ABOVE the
// section-edit tier: plain admins with website-leads edit rights can move
// statuses / assign / schedule, but only Super Admins and Department Managers
// can rewrite what the lead submitted or remove it entirely. Deletes go
// through the service-role client on purpose — the tables carry no DELETE RLS
// policy, so this gated action is the only path that can remove a row.

const INQUIRY_EDITABLE_FIELDS = ['company', 'contact_person', 'email', 'phone', 'num_guards', 'site_details'] as const
const APPLICATION_EDITABLE_FIELDS = ['full_name', 'mobile', 'position', 'license_no', 'experience'] as const

export type LeadEditFields = Partial<Record<
  (typeof INQUIRY_EDITABLE_FIELDS)[number] | (typeof APPLICATION_EDITABLE_FIELDS)[number],
  string | number | null
>>

async function requireLeadManager(table: string, resourceId: string): Promise<
  { ok: true; userId: string } | { ok: false; error: string }
> {
  const gate = await requireSectionEdit('website-leads')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!gate.access.isSuperAdmin && !gate.access.isDepartmentManager) {
    return { ok: false, error: 'Only Super Admins and Department Managers can do this.' }
  }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId, resourceType: table, resourceId,
  })
  if (!rl.allowed) return { ok: false, error: 'Too many requests — please wait a moment and try again.' }
  return { ok: true, userId: gate.access.userId }
}

/** Edit a lead's submitted details (SA / Dept Manager only). Field whitelist
 *  per table; audit-logs the changed field NAMES only (no PII values). */
export async function updateLeadDetails(
  table: 'website_inquiries' | 'website_applications',
  id: string,
  fields: LeadEditFields,
): Promise<Result> {
  const gate = await requireLeadManager(table, id)
  if (!gate.ok) return gate

  const allowed: readonly string[] = table === 'website_inquiries' ? INQUIRY_EDITABLE_FIELDS : APPLICATION_EDITABLE_FIELDS
  const patch: Record<string, string | number | null> = {}
  for (const [key, raw] of Object.entries(fields ?? {})) {
    if (!allowed.includes(key)) continue
    if (key === 'num_guards') {
      if (raw === null || raw === '') { patch[key] = null; continue }
      const n = typeof raw === 'number' ? raw : parseInt(String(raw), 10)
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'Guards must be a whole number of 0 or more.' }
      patch[key] = Math.floor(n)
      continue
    }
    const v = typeof raw === 'string' ? raw.trim() : raw == null ? null : String(raw).trim()
    patch[key] = v || null
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'Nothing to save.' }

  // The identity field can't be blanked out.
  const identityField = table === 'website_inquiries' ? 'company' : 'full_name'
  if (identityField in patch && !patch[identityField]) {
    return { ok: false, error: `${table === 'website_inquiries' ? 'Company' : 'Applicant name'} cannot be empty.` }
  }

  const supabase = await createClient()
  const { data: updated, error } = await (supabase as any)
    .from(table).update(patch).eq('id', id).select('id')
  if (error) return { ok: false, error: error.message }
  if (!updated || updated.length === 0) return { ok: false, error: 'Lead not found (refresh).' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.website_lead.update,
    resourceType: table,
    resourceId: id,
    metadata: { changed: Object.keys(patch) },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

/** Permanently delete a lead (SA / Dept Manager only). Service-role delete —
 *  see the block comment above. */
export async function deleteLead(
  table: 'website_inquiries' | 'website_applications',
  id: string,
): Promise<Result> {
  const gate = await requireLeadManager(table, id)
  if (!gate.ok) return gate

  const supabase = await createClient()
  const labelCol = table === 'website_inquiries' ? 'company' : 'full_name'

  // Read the WHOLE row — it becomes the restore payload, so a partial select
  // would quietly drop `meta` breadcrumbs (status_history, converted,
  // proposal_sent_at, survey, documents) on the way back.
  const { data: row, error: readErr } = await (supabase as any)
    .from(table).select('*').eq('id', id).maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!row) return { ok: false, error: 'Lead not found (refresh).' }

  const admin = createAdminClient()

  // Archive BEFORE removing. If the insert fails the lead is still there, which
  // is the safe direction to fail — the reverse would lose it outright.
  const { data: trashed, error: trashErr } = await (admin as any).from('website_leads_trash').insert({
    source_table: table,
    lead_id: id,
    payload: row,
    label: row[labelCol] ?? null,
    status: row.status ?? null,
    lead_created_at: row.created_at ?? null,
    deleted_by: gate.userId,
  }).select('id').maybeSingle()

  // The archive row's id — what the "Undo" on the delete toast restores from.
  let trashId: string | undefined = trashed?.id

  if (trashErr) {
    // 23505 = already in the trash (double-submit). The lead may still be in
    // the base table, so fall through to the delete rather than bailing — but
    // recover the existing archive row's id so undo still works.
    if (trashErr.code !== '23505') return { ok: false, error: trashErr.message }
    const { data: existing } = await (admin as any)
      .from('website_leads_trash')
      .select('id').eq('source_table', table).eq('lead_id', id).maybeSingle()
    trashId = existing?.id
  }

  const { error: delErr } = await (admin as any).from(table).delete().eq('id', id)
  if (delErr) return { ok: false, error: delErr.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.website_lead.delete,
    resourceType: table,
    resourceId: id,
    metadata: { label: row[labelCol] ?? null, status: row.status, recoverable: true },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, trashId }
}

/** Move a trashed lead back into its source table (SA / Dept Manager only).
 *
 *  Goes through the `restore_website_lead` RPC rather than an insert here,
 *  for two reasons the app layer can't provide:
 *   - it suppresses the `notify_new_website_lead` AFTER-INSERT trigger for the
 *     transaction, so putting a lead back doesn't ring the "New website inquiry"
 *     bell as though it had just arrived (caught by a live round-trip smoke);
 *   - the re-insert and the trash-delete land in ONE transaction, so there's no
 *     window where the lead is both restored and still sitting in the trash.
 *
 *  The archived payload is replayed verbatim, so the lead returns with its
 *  original id, status, assignee and `meta` breadcrumbs intact. */
export async function restoreLead(trashId: string): Promise<Result> {
  const gate = await requireLeadManager('website_leads_trash', trashId)
  if (!gate.ok) return gate

  const admin = createAdminClient()
  const { data, error } = await (admin as any).rpc('restore_website_lead', { p_trash_id: trashId })
  if (error) {
    if (error.code === 'P0002' || /not found/i.test(error.message ?? '')) {
      return { ok: false, error: 'Not in the trash any more (refresh).' }
    }
    return { ok: false, error: error.message }
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    { source_table: string; lead_id: string; label: string | null } | undefined

  await logAuditEvent({
    action: AUDIT_ACTIONS.website_lead.restore,
    resourceType: row?.source_table ?? 'website_leads_trash',
    resourceId: row?.lead_id ?? trashId,
    metadata: { label: row?.label ?? null },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

/** Permanently destroy a trashed lead (SA / Dept Manager only). Unrecoverable —
 *  this is the only path that actually loses data, which is why it lives behind
 *  the Trash page rather than on the row itself. */
export async function purgeLead(trashId: string): Promise<Result> {
  const gate = await requireLeadManager('website_leads_trash', trashId)
  if (!gate.ok) return gate

  const supabase = await createClient()
  const { data: entry, error: readErr } = await (supabase as any)
    .from('website_leads_trash')
    .select('id, source_table, lead_id, label, status')
    .eq('id', trashId)
    .maybeSingle()
  if (readErr) return { ok: false, error: readErr.message }
  if (!entry) return { ok: false, error: 'Not in the trash any more (refresh).' }

  const admin = createAdminClient()
  const { error: delErr } = await (admin as any).from('website_leads_trash').delete().eq('id', trashId)
  if (delErr) return { ok: false, error: delErr.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.website_lead.purge,
    resourceType: entry.source_table,
    resourceId: entry.lead_id,
    metadata: { label: entry.label ?? null, status: entry.status },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

// E2 — signed read URL for applicant-uploaded documents (10-minute expiry).
// Uses the admin client so the bucket can have private ACL / RLS on uploads.
export async function getApplicantDocumentSignedUrl(
  applicationId: string,
  path: string,
): Promise<{ ok: true; data: { url: string } } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('website-leads', 'view applicant documents')
  if (!gate.ok) return { ok: false, error: gate.error }
  // The bare `startsWith(`${applicationId}/`)` this replaces got the separator
  // right, so it was never prefix-confusable — but it accepted traversal, and
  // the mint below runs on the SERVICE-ROLE client, which can reach any object
  // in the bucket. isPathUnderScope rejects `..`, `.`, `//`, a leading slash and
  // backslashes outright rather than normalising them.
  if (!isPathUnderScope(path, applicationId)) return { ok: false, error: 'Invalid document path.' }
  const admin: any = createAdminClient()
  const { data, error } = await admin.storage.from('applicant-documents').createSignedUrl(path, 600)
  if (error || !data?.signedUrl) return { ok: false, error: 'Could not open document.' }
  return { ok: true, data: { url: data.signedUrl } }
}
