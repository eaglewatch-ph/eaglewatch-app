'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { employeeFullNameForUser } from '@/lib/employees/full-name-for-user'
import { logAuditEvent } from '@/lib/audit-log'
import { buildDmcProps, renderDmcBuffer, renderBundleBuffer } from '@/lib/dmc/render'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'
import { toLineItems } from '@/lib/dmc/line-items'
import { toDmcSnapshot, propsForStoredDoc } from '@/lib/dmc/snapshot'
import { refreshBeyondSupplement } from '@/lib/dmc/supplement'
import { runDmcDriftCheck } from '@/lib/dmc/drift-check'
import type { DmcDriftCheck } from '@/lib/dmc/drift-check'
import { sendEmail } from '@/lib/notifications/email'
import { escapeHtml } from '@/lib/notifications/email-body-lines'
import { createHash } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { toDmcAuditEntries } from '@/lib/dmc/audit-entries'
import { attachSignedScan } from '@/lib/dmc/signed-scan-attach'
import { SIGNED_SCAN_MAX_BYTES, SIGNED_SCAN_MSG, SIGNED_SCAN_NAME_MAX, sniffSignedScanType } from '@/lib/dmc/signed-scan'
import { UUID_RE } from '@/lib/uuid'
import { PERIOD_CODE_RE } from '@/lib/dmc/href'
import { dmcPeriodLabel } from '@/lib/dmc/period-label'

// Viewing the DMC section takes BOTH keys: the Manhour layout needs 'manhour' and the DMC page also 'manhour-dmc' (nested gate, lib/nav/hubs.ts).
// Every action below goes through this one check, as the tables' policies and DMC functions do in the database (#3175). The admin role is part of it:
// canViewSection also admits a profile that holds classifications but no admin role, and the admin layout refuses that account (R3-B3).
function canViewDmc(access: AdminAccess | null): boolean {
  return !!access?.isAdmin && canViewSection(access, 'manhour') && canViewSection(access, 'manhour-dmc')
}

// `warning`: the document itself saved, but a non-fatal follow-up write (line items, the over-12h
// supplement) failed. The audit event already records the detail; this tells the person at the
// screen so they can regenerate instead of finding the gap later.
type Result = { ok: true; data: { id: string }; warning?: string } | { ok: false; error: string }

// The builder refuses a partial DTR read (never a clean zero-hours chart): every caller answers with this fixed text, before any upload or write.
const DTR_READ_ERROR = "Couldn't read the DTR for this store — try again."

const PERIOD_CHECK_FAILED = "Couldn't check the payroll period — try again."
const PERIOD_MISMATCH = "These dates don't match this payroll period — refresh the page and try again."
const PERIOD_CHANGED = "The store's payroll batch or calendar changed while the sheet was being made. Generate it again."

// Best-effort drop of a PDF uploaded just before a refused save. The refusal can come from a call that lost a race to another save of the same path
// (22023: path already referenced; 23505 when both passed that check), whose committed sheet row points at this very file. The decision is the database's:
// dmc_claim_upload_discard, under a per-path lock the save functions also take, answers true only when no sheet row references the path and then refuses
// every later save of it, so a save cannot slip in between the check and the delete. Anything but a clean true (false, an rpc error) keeps the upload: an
// orphan is harmless, a deleted live PDF is not.
async function removeUnreferencedUpload(admin: ReturnType<typeof createAdminClient>, path: string): Promise<void> {
  try {
    const { data: claimed, error: claimErr } = await admin.rpc('dmc_claim_upload_discard', { p_path: path })
    if (claimErr || claimed !== true) {
      console.error('[dmc] upload kept: referenced or claim failed')
      return
    }
    const { error: rmErr } = await admin.storage.from('dmc-documents').remove([path])
    if (rmErr) console.error('[dmc] orphan upload cleanup failed')
  } catch {
    console.error('[dmc] orphan upload cleanup failed')
  }
}

function saveWarning(failed: { lineItems: boolean; supplement: boolean }): string | undefined {
  const parts: string[] = []
  if (failed.lineItems) parts.push('its line items could not be saved')
  if (failed.supplement) parts.push('the over-12h supplement could not be updated')
  return parts.length ? `DMC saved, but ${parts.join(' and ')} — regenerate to retry.` : undefined
}

// Said when Generate / Regenerate replaced or voided an over-12h supplement the client had ALREADY signed:
// the page otherwise reads only "generated" and nobody knows a new signature is needed (#2793).
function signedSupplementNotice(s: { action: string; replacedSigned?: boolean; signedUnknown?: boolean } | null): string | undefined {
  if (s?.signedUnknown && !s.replacedSigned) {
    return s.action === 'void'
      ? 'We could not confirm whether the earlier over-12h supplement was already signed. It was voided because no hours over 12 remain: ask the client whether they had signed it.'
      : 'We could not confirm whether the earlier over-12h supplement was already signed. A new unsigned one replaced it: ask the client whether they signed the earlier one before sending the new one.'
  }
  if (!s?.replacedSigned) return undefined
  if (s.action === 'void') {
    return 'The earlier over-12h supplement was already signed. It was voided because no hours over 12 remain, so no new signature is needed.'
  }
  return 'The earlier over-12h supplement was already signed. It was replaced by a new unsigned one, so the client needs to sign it again.'
}

function joinWarnings(...parts: (string | undefined)[]): string | undefined {
  const kept = parts.filter((p): p is string => !!p)
  return kept.length ? kept.join(' ') : undefined
}

// ─── D1 — generateDmc ────────────────────────────────────────────────────────

export async function generateDmc(input: {
  detachmentId: string
  clientId: string
  clientName: string
  periodCode: string
  periodStart: string
  periodEnd: string
  periodType: 'payroll' | 'billing'
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('manhour-dmc', 'generate manhour charts')
  if (!gate.ok) return { ok: false, error: gate.error }
  // The tables' policies admit an editor only together with the section VIEW right (#3175), like the page: refuse a read-restricted admin here with a clear message.
  if (!canViewDmc(gate.access)) return { ok: false, error: 'Your classification has no access to the DMC section' }

  const supabase = await createClient()
  const sb = supabase as any
  const admin = createAdminClient()

  // INVERTED gate: the period must be CLOSED. A failed lookup ('unknown') still refuses, but says so — it is not "not closed yet".
  const lock = await periodLockState(supabase, input.detachmentId, input.periodEnd)
  if (lock === 'unknown') return { ok: false, error: periodLockMessage(lock)! }
  if (lock !== 'closed') {
    return { ok: false, error: 'Period is not closed yet — cannot generate a DMC of record.' }
  }

  // The dates are client-sent: they must be the canonical start/end of this store's period `periodCode` (same
  // lookup as the SA print), or the sheet of record would be built from another period's hours under this code.
  const { data: det, error: detErr } = await sb.from('detachments').select('batch_id').eq('id', input.detachmentId).maybeSingle()
  if (detErr || !det) return { ok: false, error: PERIOD_CHECK_FAILED }
  const { data: per, error: perErr } = det.batch_id
    ? await sb.from('payroll_periods').select('start_date, end_date').eq('batch_id', det.batch_id).eq('period_code', input.periodCode).maybeSingle()
    : { data: null, error: null }
  if (perErr) return { ok: false, error: PERIOD_CHECK_FAILED }
  if (!per || per.start_date !== input.periodStart || per.end_date !== input.periodEnd) {
    return { ok: false, error: PERIOD_MISMATCH }
  }

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  // Prepared-by = generating user's full_name; reviewed-by resolved from
  // the detachment's Security Assistant; approved-by filled at sign time.
  const [meName, { data: saRow }] = await Promise.all([
    // Alias-aware: a linked (second) login stamps its own person's name, not the email fallback.
    employeeFullNameForUser(sb, user.id),
    sb
      .from('detachment_supervisors')
      // A permanent-out SA must not stamp new DMCs as reviewer; falls back
      // to blank exactly as when the site has no SA.
      .select('employees!inner(full_name, status)')
      .eq('detachment_id', input.detachmentId)
      .eq('position', 'Security Assistant')
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
      .limit(1)
      .maybeSingle(),
  ])
  const preparedBy: string = meName ?? user.email ?? ''
  const reviewedBy: string = (saRow as any)?.employees?.full_name ?? ''

  let built: Awaited<ReturnType<typeof buildDmcProps>>
  try {
    built = await buildDmcProps(sb, {
      detachmentId: input.detachmentId,
      clientName: input.clientName,
      periodCode: input.periodCode,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      periodType: input.periodType,
      preparedBy,
      reviewedBy,
      approvedBy: '',
    })
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: DTR_READ_ERROR }
    throw e
  }
  const { props, aggregate } = built

  const buffer = await renderDmcBuffer(props)
  const ts = Date.now()
  const path = `${input.detachmentId}/${input.periodCode}/${input.periodType}/unsigned-${ts}.pdf`
  const { error: upErr } = await admin.storage
    .from('dmc-documents')
    .upload(path, buffer, { contentType: 'application/pdf', upsert: false })
  if (upErr) return { ok: false, error: `Upload failed: ${upErr.message}` }

  // One-step save (#3314): the function locks the store and saves the sheet with the batch the dates were checked against above, refusing as stale (EWD01)
  // if the store has since moved to another batch (even one with identical dates), lost its batch or client, or that batch's calendar changed.
  const { data: saved, error: insErr } = await sb.rpc('dmc_insert_generated_sheet', {
    p_detachment_id: input.detachmentId,
    p_client_id: input.clientId,
    p_period_code: input.periodCode,
    p_period_type: input.periodType,
    p_period_start: input.periodStart,
    p_period_end: input.periodEnd,
    p_batch_id: det.batch_id,
    p_pdf_path: path,
    p_prepared_by_name: preparedBy,
    p_reviewed_by_name: reviewedBy || null,
    // Decision D5 / extras E8 + E9: freeze the label and the whole chart as generated.
    // Signing and the client bundle render from render_props, never from live DTR.
    p_group_label: String(props.storeGroup),
    p_render_props: toDmcSnapshot(props),
  })
  const savedRow = Array.isArray(saved) ? saved[0] : saved
  if (insErr) {
    // A Postgres refusal (a five-character SQLSTATE: 23505, EWD01, 22023, 42501, …) rolled this save back, so the PDF uploaded above usually belongs to no
    // document: drop it (best effort), or it stays in storage as a path a later save could be offered (R5-B1). But 22023 / 23505 can come from a call whose
    // committed row already references this path, so the database claim decides whether the file may go (removeUnreferencedUpload). Any other error (a dropped
    // connection, a gateway error) may have come after the save committed, so the upload stays; the save function accepts only a fresh upload.
    if (typeof insErr.code === 'string' && /^[0-9A-Z]{5}$/.test(insErr.code)) await removeUnreferencedUpload(admin, path)
    if (insErr.code === '23505')
      return { ok: false, error: 'A live DMC already exists for this detachment + period.' }
    // EWD01: the store's batch, client or calendar changed after the dates were checked above (raised before the row is written).
    if (insErr.code === 'EWD01') return { ok: false, error: PERIOD_CHANGED }
    return { ok: false, error: userFacingDbError(insErr, 'The DMC could not be saved. Please try again.') }
  }
  if (!savedRow?.document_id) return { ok: false, error: 'The DMC could not be saved. Please try again.' }
  const row = { id: savedRow.document_id as string, created_at: (savedRow.document_created_at ?? null) as string | null }

  // Snapshot the guard line-items for this DMC (payroll/billing only — not
  // beyond_12h). Deliberately NON-FATAL: the PDF is already in storage and the
  // dmc_documents row already exists, so throwing here would strand a document
  // of record. But it must not fail SILENTLY either — `dmc_line_items` has no
  // reader, so a broken write (an RLS narrowing, a renamed column) would be
  // invisible until someone needed the snapshot and found nothing. The outcome
  // rides on the audit event below, which the audit drawer already renders.
  const { error: liErr } = await sb
    .from('dmc_line_items')
    .insert(toLineItems(row.id, aggregate.guards))

  // The over-12h supplement rides with the payroll sheet (extra E12) — billing never builds
  // one. Non-fatal: the payroll row is already the document of record, but its outcome —
  // including a failed INSERT, which used to vanish — rides on the audit event below.
  const supplement =
    input.periodType === 'payroll'
      ? await refreshBeyondSupplement(sb, admin, {
          payrollId: row.id,
          detachmentId: input.detachmentId,
          clientId: input.clientId,
          periodCode: input.periodCode,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          title: props.title,
          branchName: props.branchName,
          periodStartLabel: props.periodStartLabel,
          periodEndLabel: props.periodEndLabel,
          beyond: aggregate.beyond,
          preparedBy,
          reviewedBy: reviewedBy || null,
          groupLabel: String(props.storeGroup),
          reason: '',
          actorId: user.id,
          mode: 'generate',
          payrollCreatedAt: row.created_at ?? null,
        })
      : null

  void logAuditEvent({
    action: 'dmc.generated',
    resourceType: 'dmc_documents',
    resourceId: row.id,
    metadata: {
      detachment_id: input.detachmentId,
      period_code: input.periodCode,
      period_type: input.periodType,
      line_items: aggregate.guards.length,
      ...(liErr ? { line_items_error: liErr.message } : {}),
      ...(supplement ? { supplement } : {}),
    },
  }).catch(() => {})

  revalidatePath('/dashboard/admin/manhour/dmc')
  revalidatePath(`/dashboard/admin/manhour/dmc/${input.detachmentId}/${input.periodCode}`)
  const warning = joinWarnings(saveWarning({ lineItems: !!liErr, supplement: !!supplement?.error }), signedSupplementNotice(supplement))
  return { ok: true, data: { id: row.id }, ...(warning ? { warning } : {}) }
}

// ─── D2 — regenerateDmc ──────────────────────────────────────────────────────

export async function regenerateDmc(input: {
  documentId: string
  reason: string
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('manhour-dmc', 'regenerate manhour charts')
  if (!gate.ok) return { ok: false, error: gate.error }
  // The tables' policies admit an editor only together with the section VIEW right (#3175), like the page: refuse a read-restricted admin here with a clear message.
  if (!canViewDmc(gate.access)) return { ok: false, error: 'Your classification has no access to the DMC section' }

  const supabase = await createClient()
  const sb = supabase as any
  const admin = createAdminClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  const { data: doc } = await sb
    .from('dmc_documents')
    .select('detachment_id, client_id, period_code, period_type, period_start, period_end, prepared_by_name, reviewed_by_name, group_label, clients(name)')
    .eq('id', input.documentId)
    .maybeSingle()
  if (!doc) return { ok: false, error: 'Document not found' }

  // A supplement has no chart of its own: it is regenerated with its payroll DMC.
  if (doc.period_type === 'beyond_12h')
    return { ok: false, error: 'An over-12-hours supplement is regenerated with its payroll DMC, not on its own.' }

  const lock = await periodLockState(supabase, doc.detachment_id, doc.period_end)
  if (lock === 'unknown') return { ok: false, error: periodLockMessage(lock)! }
  if (lock !== 'closed') return { ok: false, error: 'Period is not closed.' }

  // Build, render and upload BEFORE the dmc_regenerate RPC voids the live document: if any
  // of these fails the old DMC of record is left exactly as it was. (RPC first used to
  // void the document and then lose the new PDF to a failed upload, with no live DMC left.)
  let built: Awaited<ReturnType<typeof buildDmcProps>>
  try {
    built = await buildDmcProps(sb, {
      detachmentId: doc.detachment_id,
      clientName: doc.clients?.name ?? '',
      periodCode: doc.period_code,
      periodStart: doc.period_start,
      periodEnd: doc.period_end,
      periodType: doc.period_type,
      preparedBy: doc.prepared_by_name ?? '',
      reviewedBy: doc.reviewed_by_name ?? '',
      approvedBy: '',
    })
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: DTR_READ_ERROR }
    throw e
  }
  const { props, aggregate } = built
  const buffer = await renderDmcBuffer(props)
  const path = `${doc.detachment_id}/${doc.period_code}/${doc.period_type}/unsigned-${Date.now()}.pdf`
  const { error: upErr } = await admin.storage
    .from('dmc-documents')
    .upload(path, buffer, { contentType: 'application/pdf', upsert: false })
  if (upErr) return { ok: false, error: `Upload failed: ${upErr.message}` }

  // Void + insert + stamp is ONE transaction inside the RPC (the PDF path, names, frozen chart and label ride in
  // with the call): a failure leaves the old DMC live, never a void one with the only live row lacking its PDF.
  const groupLabelAfter = String(props.storeGroup)
  const { data: newId, error: rpcErr } = await sb.rpc('dmc_regenerate', {
    p_detachment_id: doc.detachment_id,
    p_period_code: doc.period_code,
    p_period_type: doc.period_type,
    p_period_start: doc.period_start,
    p_period_end: doc.period_end,
    p_client_id: doc.client_id,
    p_reason: input.reason,
    p_actor: user.id,
    p_pdf_path: path,
    p_prepared_by_name: doc.prepared_by_name,
    p_reviewed_by_name: doc.reviewed_by_name,
    p_render_props: toDmcSnapshot(props),
    p_group_label: groupLabelAfter,
    // the live document this call read: the RPC refuses (EWD01) when a newer one replaced it while we rendered
    p_expected_live_id: input.documentId,
  })
  if (rpcErr) {
    if (rpcErr.code === 'EWD01') {
      // EWD01 is raised before any write, so the PDF uploaded above belongs to no document: drop it (best effort), unless the database claim finds a sheet
      // row already referencing that path (removeUnreferencedUpload). Any other error, or none, may have committed, so the upload stays.
      await removeUnreferencedUpload(admin, path)
      return { ok: false, error: 'This DMC was replaced by a newer version while it was being regenerated. Reload the page and check the current version before regenerating again.' }
    }
    return { ok: false, error: rpcErr.message }
  }

  // Snapshot guard line-items for the new document version
  const { error: liErr } = await sb
    .from('dmc_line_items')
    .insert(toLineItems(newId as string, aggregate.guards))
  const lineItems = aggregate.guards.length
  const lineItemsError = liErr?.message ?? null

  // The over-12h supplement rides with the payroll sheet (extra E12): regenerating
  // payroll replaces it from the corrected DTR; regenerating billing leaves it alone.
  const supplement =
    doc.period_type === 'payroll'
      ? await refreshBeyondSupplement(sb, admin, {
          payrollId: newId as string,
          detachmentId: doc.detachment_id,
          clientId: doc.client_id,
          periodCode: doc.period_code,
          periodStart: doc.period_start,
          periodEnd: doc.period_end,
          title: props.title,
          branchName: props.branchName,
          periodStartLabel: props.periodStartLabel,
          periodEndLabel: props.periodEndLabel,
          beyond: aggregate.beyond,
          preparedBy: doc.prepared_by_name ?? '',
          reviewedBy: doc.reviewed_by_name ?? null,
          groupLabel: groupLabelAfter,
          reason: 'Replaced with payroll regenerate: ' + input.reason,
          actorId: user.id,
          mode: 'regenerate',
        })
      : null

  void logAuditEvent({
    action: 'dmc.regenerated',
    resourceType: 'dmc_documents',
    resourceId: newId as string,
    metadata: {
      from: input.documentId,
      reason: input.reason,
      line_items: lineItems,
      ...(lineItemsError ? { line_items_error: lineItemsError } : {}),
      group_label_before: doc.group_label ?? null,
      group_label_after: groupLabelAfter,
      ...(supplement ? { supplement } : {}),
    },
  }).catch(() => {})

  revalidatePath('/dashboard/admin/manhour/dmc')
  const warning = joinWarnings(saveWarning({ lineItems: !!lineItemsError, supplement: !!supplement?.error }), signedSupplementNotice(supplement))
  return { ok: true, data: { id: newId as string }, ...(warning ? { warning } : {}) }
}

// ─── D2 — uploadSignedScan ───────────────────────────────────────────────────

export async function uploadSignedScan(input: {
  documentId: string
  signedByName: string
  signedAt: string
  fileBase64: string
  /** One id per picked file, kept across retries of the same submit. */
  clientSubmissionId: string
}): Promise<Result> {
  const gate = await requireAdminSectionEdit('manhour-dmc', 'upload signed manhour scans')
  if (!gate.ok) return { ok: false, error: gate.error }
  // The tables' policies admit an editor only together with the section VIEW right (#3175), like the page: refuse a read-restricted admin here with a clear message.
  if (!canViewDmc(gate.access)) return { ok: false, error: 'Your classification has no access to the DMC section' }

  // Same checks as the SA action, before anything is stored: a trimmed signer name, the real file type from the bytes (never the caller's
  // extension: the form sends compressed JPEG bytes whatever was picked), the size cap, and a retry id.
  const name = typeof input.signedByName === 'string' ? input.signedByName.trim() : ''
  if (!name || name.length > SIGNED_SCAN_NAME_MAX) return { ok: false, error: SIGNED_SCAN_MSG.needName }
  if (typeof input.clientSubmissionId !== 'string' || !UUID_RE.test(input.clientSubmissionId) || typeof input.fileBase64 !== 'string') return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  const bytes = Buffer.from(input.fileBase64, 'base64')
  if (bytes.length > SIGNED_SCAN_MAX_BYTES) return { ok: false, error: SIGNED_SCAN_MSG.tooBig }
  const ext = sniffSignedScanType(bytes)
  if (!ext) return { ok: false, error: SIGNED_SCAN_MSG.badType }

  const supabase = await createClient()
  const sb = supabase as any

  const { data: doc } = await sb
    .from('dmc_documents')
    .select('id, detachment_id, period_code, period_type')
    .eq('id', input.documentId)
    .maybeSingle()
  if (!doc) return { ok: false, error: 'Document not found' }

  // The file upload, the history row, the signed_* columns and the audit row are one shared path with the SA's upload (#2508): the
  // database function re-checks this admin's manhour-dmc edit right and keeps every earlier copy in dmc_signed_scans.
  const r = await attachSignedScan({
    admin: createAdminClient(), actorId: gate.access.userId, source: 'admin', doc,
    bytes, ext, signedByName: name, signedAt: input.signedAt, clientSubmissionId: input.clientSubmissionId,
  })
  if (!r.ok) {
    return { ok: false, error: r.reason === 'upload' ? SIGNED_SCAN_MSG.upload : r.reason === 'refused' ? SIGNED_SCAN_MSG.cantAttach : r.reason === 'invalid' ? SIGNED_SCAN_MSG.badDate : r.reason === 'superseded' ? SIGNED_SCAN_MSG.superseded : r.reason === 'mismatch' ? SIGNED_SCAN_MSG.mismatch : SIGNED_SCAN_MSG.failed }
  }

  revalidatePath(`/dashboard/admin/manhour/dmc/${doc.detachment_id}/${doc.period_code}`)
  return { ok: true, data: { id: input.documentId } }
}

// ─── D2 — verifyDmcIntegrity ─────────────────────────────────────────────────

export async function verifyDmcIntegrity(
  documentId: string,
): Promise<{ ok: true; match: boolean } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }

  const supabase = await createClient()
  const sb = supabase as any
  const admin = createAdminClient()

  const { data: doc } = await sb
    .from('dmc_documents')
    .select('signed_pdf_path, signed_pdf_sha256')
    .eq('id', documentId)
    .maybeSingle()
  if (!doc?.signed_pdf_path || !doc.signed_pdf_sha256)
    return { ok: false, error: 'No signed PDF to verify.' }

  const { data: file, error } = await admin.storage
    .from('dmc-documents')
    .download(doc.signed_pdf_path)
  if (error || !file) return { ok: false, error: 'Could not read signed PDF.' }

  const buf = Buffer.from(await file.arrayBuffer())
  return {
    ok: true,
    match: createHash('sha256').update(buf).digest('hex') === doc.signed_pdf_sha256,
  }
}

// ─── D2 — checkDmcDrift ──────────────────────────────────────────────────────

// NOTE: do NOT re-export DmcDriftCheck from here. A bare `export type { X }` in
// a 'use server' module is not erased by the SWC transform — it emits a runtime
// binding and the build logs `ReferenceError: DmcDriftCheck is not defined`
// while still exiting 0. Consumers import the type from '@/lib/dmc/drift-check',
// which is where it lives anyway.

/**
 * Compare a chart's frozen `dmc_line_items` snapshot against a freshly
 * re-derived aggregate.
 *
 * A DMC's hours are recomputed from live DTR on every render
 * (`buildDmcProps`) — for legacy rows; since Migration C, signing and the
 * bundle render from render_props — so a sound-off corrected after the client
 * signed leaves the signed chart quietly out of date. `signed_pdf_sha256` proves the FILE
 * wasn't altered; this proves whether the NUMBERS behind it still hold — the
 * two together are what a billing dispute needs.
 *
 * The check itself lives in `lib/dmc/drift-check.ts` because the nightly
 * `dmc-drift-sweep` cron runs the SAME function — two implementations would
 * eventually disagree, and then neither answer would be worth anything.
 *
 * Read-only, so it takes the view axis exactly like its siblings
 * (`verifyDmcIntegrity` / `previewDmc` / `loadDmcAuditEntries`), and it
 * deliberately does NOT write the drift_* columns: the cron is the only writer,
 * so this stays a pure read and needs no write gate. The badge on the list can
 * therefore be staler than this drawer, which is why the badge shows when it
 * was last checked.
 */
export async function checkDmcDrift(
  documentId: string,
): Promise<{ ok: true; data: DmcDriftCheck } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }

  const supabase = await createClient()

  try {
    const outcome = await runDmcDriftCheck(supabase as any, documentId)
    if (outcome.kind === 'checked') return { ok: true, data: outcome.check }
    return { ok: false, error: outcome.reason }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Drift check failed' }
  }
}

// ─── D3 — sendForDigitalSigning ──────────────────────────────────────────────

const NOTHING_TO_SIGN = 'Nothing left to sign for this client and period.'
const PERIOD_CODE_REFUSED = 'This period code cannot be sent for signing.'
const CALENDAR_MISMATCH = 'A DMC for this period does not match the payroll calendar.'

export async function sendForDigitalSigning(input: {
  clientId: string
  periodCode: string
}): Promise<{ ok: true; data: { url: string; emailed: boolean } } | { ok: false; error: string }> {
  const gate = await requireAdminSectionEdit('manhour-dmc', 'send DMCs for digital signing')
  if (!gate.ok) return { ok: false, error: gate.error }
  // A 'read'-restricted admin has no view of the DMC section (the page refuses them): the signing-link function below would otherwise
  // issue a link for a client they cannot see. Refuse here the same way the page does.
  if (!canViewDmc(gate.access)) return { ok: false, error: 'Your classification has no access to the DMC section' }

  // the period code reaches the client's email subject and body: only the shape the app uses for DMC period codes goes on (the function repeats it)
  if (typeof input.periodCode !== 'string' || !PERIOD_CODE_RE.test(input.periodCode)) return { ok: false, error: PERIOD_CODE_REFUSED }

  const supabase = await createClient()
  // The portal address is read by the server, after the DMC edit gate above.
  const sb = createAdminClient() as any

  const { data: client } = await sb
    .from('clients')
    .select('name, signature_mode, dmc_portal_email')
    .eq('id', input.clientId)
    .maybeSingle()
  if (!client) return { ok: false, error: 'Client not found' }
  if (!['digital', 'both'].includes(client.signature_mode ?? 'paper'))
    return { ok: false, error: 'Client is not opted into digital signing.' }
  if (!client.dmc_portal_email) return { ok: false, error: 'Client has no DMC portal email set.' }

  // No session role writes dmc_sign_tokens, and no session role may execute the issuing function (#3032): it is service_role-only, so a signed-in
  // editor cannot call it through PostgREST and skip the audit row and the email below. The function takes the session's user as p_actor and
  // re-checks that account's manhour-dmc edit right, the client's opt-in and portal email under a per-client-period lock, mints the token and
  // expiry itself, and revokes the other live links + inserts the new one in ONE transaction.
  if (!hasAdminClient()) return { ok: false, error: 'The signing link could not be created. Please try again.' }
  const { data: issued, error: issueErr } = await (createAdminClient() as any).rpc('dmc_issue_sign_token', {
    p_actor: gate.access.userId,
    p_client_id: input.clientId,
    p_period_code: input.periodCode,
  })
  const row = Array.isArray(issued) ? issued[0] : issued
  // userFacingDbError redacts a 22023 to the fallback; this one refusal (no unsigned live DMC for the period, e.g. voided or signed while the page
  // was open) and the one for a document whose dates are not its payroll calendar's are actionable, so their fixed texts are returned (dmc_issue_sign_token, 20270125100200)
  if (issueErr?.code === '22023' && issueErr.message === NOTHING_TO_SIGN) return { ok: false, error: NOTHING_TO_SIGN }
  if (issueErr?.code === '22023' && issueErr.message === CALENDAR_MISMATCH) return { ok: false, error: CALENDAR_MISMATCH }
  if (issueErr) return { ok: false, error: userFacingDbError(issueErr, 'The signing link could not be created. Please try again.') }
  if (!row?.token) return { ok: false, error: 'The signing link could not be created. Please try again.' }
  const token: string = row.token
  const expires: string = row.expires_at
  // deliver to the address the function validated under its lock, not the one read above before this call queued
  const recipient: string | null = row.recipient_email ?? null
  if (!recipient) return { ok: false, error: 'The signing link could not be created. Please try again.' }
  // The email names the period by the dates the function computed in its own transaction from the client's live unsigned documents (each checked against
  // its payroll calendar), never by the stored code: a DMC editor can store any shape-valid text as a document's period_code (PAYMENT-OVERDUE), and the
  // dates of a document can change between a read here and the link being issued (#3183, PR #3294 R2-B1, R3-B1/B2/B3). No dates, no email.
  if (!row.period_start || !row.period_end) return { ok: false, error: 'The signing link could not be created. Please try again.' }
  const periodLabel = dmcPeriodLabel(row.period_start, row.period_end)

  void logAuditEvent({
    action: 'dmc.token_issued',
    resourceType: 'dmc_sign_tokens',
    resourceId: `${input.clientId}:${input.periodCode}`, // never the token: the audit log is readable (#2938)
    metadata: { client_id: input.clientId, period_code: input.periodCode },
  }).catch(() => {})

  // NEXT_PUBLIC_APP_URL is the canonical absolute-URL env var in this codebase
  // (see lib/notifications/admin-notify.ts and lib/guard-requests/notifications.ts)
  const base = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const url = `${base}/client-portal/dmc/${token}`

  const res = await sendEmail({
    to: recipient,
    subject: `Sign your Detachment Manhour Charts — period ${periodLabel}`,
    html: `<p>Please review and sign your DMC(s) for period ${escapeHtml(periodLabel)}.</p><p><a href="${url}">Open signing portal</a></p><p>This link expires on ${new Date(expires).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })}.</p>`,
    log: { source: 'dmc', kind: 'dmc.sign_link' },
  })

  return { ok: true, data: { url, emailed: res.ok } }
}

// ─── D4/D5 helpers ───────────────────────────────────────────────────────────

/** Live preview — works on OPEN periods. No row written. */
export async function previewDmc(input: {
  detachmentId: string
  clientName: string
  periodCode: string
  periodStart: string
  periodEnd: string
  periodType: 'payroll' | 'billing'
}): Promise<{ ok: true; base64: string } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }
  const supabase = await createClient()
  const sb = supabase as any
  let props: Awaited<ReturnType<typeof buildDmcProps>>['props']
  try {
    ;({ props } = await buildDmcProps(sb, {
      detachmentId: input.detachmentId,
      clientName: input.clientName,
      periodCode: input.periodCode,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      periodType: input.periodType,
      preparedBy: '',
      reviewedBy: '',
      approvedBy: '',
      watermark: 'PREVIEW — not an official record',
    }))
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: DTR_READ_ERROR }
    throw e
  }
  const buffer = await renderDmcBuffer(props)
  return { ok: true, base64: buffer.toString('base64') }
}

/** Get a short-lived signed URL for a path in the dmc-documents bucket. */
export async function getDmcSignedUrl(
  path: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }
  const admin = createAdminClient()
  const { data, error } = await admin.storage
    .from('dmc-documents')
    .createSignedUrl(path, 3600)
  if (error || !data) return { ok: false, error: error?.message ?? 'Failed to sign URL' }
  return { ok: true, url: data.signedUrl }
}

// ─── B1 — generateClientBundle ───────────────────────────────────────────────

/** Produce one combined PDF of all live payroll DMCs for a (client, period). */
export async function generateClientBundle(input: {
  clientId: string
  periodCode: string
}): Promise<{ ok: true; base64: string } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }

  const supabase = await createClient()
  const sb = supabase as any

  // Fetch the client name
  const { data: client } = await sb
    .from('clients')
    .select('name')
    .eq('id', input.clientId)
    .maybeSingle()
  if (!client) return { ok: false, error: 'Client not found' }

  // Fetch all live payroll dmc_documents for this (client, period)
  const { data: docs, error: docsErr } = await sb
    .from('dmc_documents')
    .select('detachment_id, period_start, period_end, prepared_by_name, reviewed_by_name, render_props')
    .eq('client_id', input.clientId)
    .eq('period_code', input.periodCode)
    .eq('period_type', 'payroll')
    .is('voided_at', null)
    .order('detachment_id')
  if (docsErr) return { ok: false, error: docsErr.message }
  if (!docs || docs.length === 0)
    return { ok: false, error: 'No generated payroll DMCs for this client + period.' }

  // Build props for each detachment in parallel
  let sheetResults: Awaited<ReturnType<typeof propsForStoredDoc>>[]
  try {
  sheetResults = await Promise.all(
    (docs as Array<{ detachment_id: string; period_start: string; period_end: string; prepared_by_name: string | null; reviewed_by_name: string | null; render_props: unknown }>).map((doc) =>
      // D5: a frozen sheet stays frozen; only legacy rows (no snapshot) render from live DTR.
      propsForStoredDoc(doc.render_props, () => buildDmcProps(sb, {
        detachmentId: doc.detachment_id,
        clientName: client.name,
        periodCode: input.periodCode,
        periodStart: doc.period_start,
        periodEnd: doc.period_end,
        periodType: 'payroll',
        preparedBy: doc.prepared_by_name ?? '',
        reviewedBy: doc.reviewed_by_name ?? '',
        approvedBy: '',
      }).then((r) => r.props)),
    ),
  )
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: DTR_READ_ERROR }
    throw e
  }
  const liveSheets = sheetResults.filter((r) => r.source === 'live').length
  if (liveSheets > 0)
    console.log(`[dmc] bundle ${input.clientId} ${input.periodCode}: ${liveSheets} of ${sheetResults.length} sheet(s) rendered live (legacy, no snapshot)`)

  const buffer = await renderBundleBuffer(sheetResults.map((r) => r.props))
  return { ok: true, base64: buffer.toString('base64') }
}

const AUDIT_LOAD_ERROR = 'Could not load the audit history. Try again.'

/** Load audit_log rows for a given dmc_document id — used by the work surface drawer. */
export async function loadDmcAuditEntries(
  documentId: string,
): Promise<{ ok: true; entries: Array<{ id: string; action: string; created_at: string; actor_name: string | null; metadata: Record<string, unknown> | null }> } | { ok: false; error: string }> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; audit_log RLS used to block that
  // caller, so the service-role read below needs the admin tier as its own backstop.
  if (!access || !canViewDmc(access)) return { ok: false, error: 'Forbidden' }
  // audit_log RLS admits only the super-admin, so the session client returned an empty history to every other admin
  // with DMC access. The section gate above is the authorization; the read itself is service-role (same pattern as
  // clients/companies/import/history.ts and loadDarAuditEntries).
  if (!hasAdminClient()) {
    console.error('[dmc] audit history unavailable: no service role')
    return { ok: false, error: AUDIT_LOAD_ERROR }
  }
  const { data, error } = await (createAdminClient() as any)
    .from('audit_log')
    .select('id, action, created_at, actor_email, metadata')
    .eq('resource_type', 'dmc_documents')
    .eq('resource_id', documentId)
    .order('created_at', { ascending: false })
    .limit(50)
  if (error) {
    console.error('[dmc] audit history read failed', { error })
    return { ok: false, error: AUDIT_LOAD_ERROR }
  }
  return { ok: true, entries: toDmcAuditEntries(data) }
}
