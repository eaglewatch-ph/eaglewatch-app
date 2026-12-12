'use server'

import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope'
import { addDaysPHT } from '@/lib/datetime/pht'
import { buildDmcProps, renderDmcBuffer, renderBeyondTwelveBuffer } from '@/lib/dmc/render'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'
import { toLineItems } from '@/lib/dmc/line-items'
import { toDmcSnapshot, fromDmcSnapshot } from '@/lib/dmc/snapshot'
import { runDmcDriftCheck } from '@/lib/dmc/drift-check'
import { resolveSaDmcTarget, type SaDmcTarget } from '@/lib/dmc/sa-dmc-gate'
import { attachSignedScan } from '@/lib/dmc/signed-scan-attach'
import { notifyDmcSignedBySa } from '@/lib/dmc/signed-scan-notify'
import { SIGNED_SCAN_MAX_BASE64_CHARS, SIGNED_SCAN_MAX_BYTES, SIGNED_SCAN_MSG, SIGNED_SCAN_NAME_MAX, signedDateToIso, sniffSignedScanType } from '@/lib/dmc/signed-scan'
import {
  isSaDmcClientKey, isSaDmcPdfPath, saDmcButtons, saDmcRecordComplete, SA_DMC_TYPES,
  type LiveDoc, type SaDmcClientKey, type SaDmcDocType,
} from '@/lib/dmc/sa-dmc-state'

// periodStart/periodEnd are the dates the page DISPLAYED: the action refuses when the code now resolves to other dates (a batch move in another tab).
type Input = { clientKey: SaDmcClientKey; detachmentId: string; periodCode: string; periodStart: string; periodEnd: string; periodType: SaDmcDocType }
export type SaDmcDrift = 'in_sync' | 'changed' | 'unverifiable' | 'check_failed'
export type SaDmcFinalData = {
  url: string
  savedAt: string
  savedBy: string | null
  supplementUrl: string | null
  record: 'complete' | 'incomplete'
  drift: SaDmcDrift | null
}
type Fail = { ok: false; error: string }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MSG = {
  invalid: "Couldn't open this DMC — reload the page and try again.",
  read: "Couldn't read every DTR row for this store — try again, or ask the payroll admin.",
  notClosed: "This period isn't closed yet — print a preview instead.",
  mismatch: 'The saved DMC for this store and period was made for a different client or dates — ask the payroll admin.',
  incomplete: 'This saved DMC is incomplete — ask the payroll admin to regenerate it.',
  stale: "Couldn't confirm the hours for this DMC — press Print again; if it keeps happening, ask the payroll admin.",
  cantSave: "You can't save this DMC.",
  failed: "Couldn't save the DMC — try again.",
  check: "Couldn't check this store — try again.",
} as const

function validate(i: unknown): Input | null {
  const v = i as Partial<Input> | null
  if (!v || !isSaDmcClientKey(v.clientKey) || typeof v.detachmentId !== 'string' || !UUID_RE.test(v.detachmentId)
    || typeof v.periodCode !== 'string' || v.periodCode.trim() === '' || typeof v.periodStart !== 'string' || !DATE_RE.test(v.periodStart) || typeof v.periodEnd !== 'string' || !DATE_RE.test(v.periodEnd) || !SA_DMC_TYPES.includes(v.periodType as SaDmcDocType)) return null
  return v as Input
}

/** Preview: the SA's own session client only (RLS backs the gate); no service role, nothing saved. Works on open and closed periods. */
// authz-ok: delegates to resolveSaDmcTarget in lib/dmc/sa-dmc-gate.ts, which calls requireSAScope and the SQL ownership rule
export async function previewSaDmc(input: Input): Promise<{ ok: true; data: { base64: string } } | Fail> {
  const v = validate(input)
  if (!v) return { ok: false, error: MSG.invalid }
  const t = await resolveSaDmcTarget({ clientKey: v.clientKey, detachmentId: v.detachmentId, periodCode: v.periodCode })
  if (!t.ok) return { ok: false, error: t.error }
  if (t.data.period.start !== v.periodStart || t.data.period.end !== v.periodEnd) return { ok: false, error: MSG.invalid }
  const rl = await gate('default_server_action', `user:${t.data.userId}`, { userId: t.data.userId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  try {
    const { props } = await buildDmcProps(t.data.supabase, {
      detachmentId: v.detachmentId, clientName: t.data.client.name, periodCode: t.data.period.code, periodStart: t.data.period.start,
      periodEnd: t.data.period.end, periodType: v.periodType, preparedBy: t.data.userName, reviewedBy: '', approvedBy: '',
      watermark: 'PREVIEW — not final',
    })
    const buffer = await renderDmcBuffer(props)
    return { ok: true, data: { base64: buffer.toString('base64') } }
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: MSG.read }
    console.error('[sa-dmc] preview failed', { detachment_id: v.detachmentId, period_code: v.periodCode, period_type: v.periodType })
    return { ok: false, error: MSG.failed }
  }
}

const DOC_COLS = 'id, period_type, client_id, period_start, period_end, pdf_path, created_at, prepared_by_name, render_props'
type DocRow = LiveDoc & { render_props: unknown }

async function readLive(t: SaDmcTarget, type: string): Promise<{ doc: DocRow | null; error: boolean }> {
  const { data, error } = await t.supabase.from('dmc_documents').select(DOC_COLS)
    .eq('detachment_id', t.detachment.id).eq('period_code', t.period.code).eq('period_type', type).is('voided_at', null).maybeSingle()
  return { doc: (data as DocRow | null) ?? null, error: !!error }
}

/** The saved copy of `type` (a session read the new policy admits), as the page shows it: fresh signed URL of pdf_path, never the signed scan. */
async function presentExisting(t: SaDmcTarget, type: SaDmcDocType, admin: any): Promise<{ ok: true; data: SaDmcFinalData } | Fail | null> {
  const { doc, error } = await readLive(t, type)
  if (error) return { ok: false, error: MSG.check }
  if (!doc) return null
  const target = { clientId: t.client.id, start: t.period.start, end: t.period.end, detachmentId: t.detachment.id, periodCode: t.period.code }
  const btn = saDmcButtons({ periodStatus: t.period.status, target, liveDocs: [doc] }).find((b) => b.type === type)
  if (btn?.problem === 'mismatch') return { ok: false, error: MSG.mismatch }
  if (btn?.problem === 'bad-path') return { ok: false, error: MSG.incomplete }
  const sign = async (path: string) => {
    const { data, error: e } = await admin.storage.from('dmc-documents').createSignedUrl(path, 3600)
    return e || !data ? null : (data.signedUrl as string)
  }
  const url = await sign(doc.pdf_path as string)
  if (!url) return { ok: false, error: MSG.failed }

  let supplementUrl: string | null = null
  let hasSupplement = false
  if (type === 'payroll') {
    const { doc: sup, error: supErr } = await readLive(t, 'beyond_12h')
    if (supErr) return { ok: false, error: MSG.check }
    if (sup && sup.client_id === t.client.id && sup.period_start === t.period.start && sup.period_end === t.period.end
      && isSaDmcPdfPath(sup.pdf_path, { detachmentId: t.detachment.id, periodCode: t.period.code, type: 'beyond_12h' })) {
      hasSupplement = true
      supplementUrl = await sign(sup.pdf_path as string)
      if (!supplementUrl) return { ok: false, error: MSG.failed }
    }
  }
  const { count, error: cErr } = await admin.from('dmc_line_items').select('id', { count: 'exact', head: true }).eq('dmc_document_id', doc.id)
  if (cErr) return { ok: false, error: MSG.check }
  const complete = saDmcRecordComplete({ type, renderProps: doc.render_props, lineItemCount: count ?? 0, hasCompatibleSupplement: hasSupplement })
  let drift: SaDmcDrift | null = null
  if (complete) {
    try {
      if (fromDmcSnapshot(doc.render_props)?.guards.length === 0) {
        // A saved empty chart has no line items for the drift check to compare: it is in sync only while the period still has no DTR rows.
        const now = await buildDmcProps(t.supabase, {
          detachmentId: t.detachment.id, clientName: t.client.name, periodCode: t.period.code, periodStart: t.period.start, periodEnd: t.period.end,
          periodType: type, preparedBy: '', reviewedBy: '', approvedBy: '',
        })
        drift = now.aggregate.guards.length === 0 ? 'in_sync' : 'changed'
      } else {
        const out = await runDmcDriftCheck(admin, doc.id)
        drift = out.kind === 'checked' ? (out.check.report.hasDrift ? 'changed' : 'in_sync') : 'unverifiable'
      }
    } catch {
      console.error('[sa-dmc] drift check failed', { document_id: doc.id })
      drift = 'check_failed'
    }
  }
  return { ok: true, data: { url, savedAt: doc.created_at, savedBy: doc.prepared_by_name, supplementUrl, record: complete ? 'complete' : 'incomplete', drift } }
}

/** Remove this attempt's own uploads once the save is known NOT to exist (best effort: a failed removal only leaves the orphan it would have left anyway). */
async function discard(admin: any, paths: string[]) {
  if (paths.length === 0) return
  try {
    const { error } = await admin.storage.from('dmc-documents').remove(paths)
    if (error) console.error('[sa-dmc] orphan upload cleanup failed')
  } catch {
    console.error('[sa-dmc] orphan upload cleanup failed')
  }
}
// Only the codes sa_save_dmc raises itself, all before any write, prove the save does not exist. Any other code (a failure reported at
// commit time, 08007 / 40003 ...) or no code (network, gateway) may still have committed, so nothing is deleted.
const NOT_SAVED_CODES = ['23505', '42501', 'EWD01']

async function saveOnce(t: SaDmcTarget, type: SaDmcDocType, admin: any): Promise<{ kind: 'saved' } | { kind: 'code'; code: string; message: string; paths: string[] } | { kind: 'fail'; error: string }> {
  let built
  try {
    built = await buildDmcProps(t.supabase, {
      detachmentId: t.detachment.id, clientName: t.client.name, periodCode: t.period.code, periodStart: t.period.start, periodEnd: t.period.end,
      periodType: type, preparedBy: t.userName, reviewedBy: '', approvedBy: '',
    })
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { kind: 'fail', error: MSG.read }
    throw e
  }
  if (!built.fingerprint) return { kind: 'fail', error: MSG.read }
  const { props, aggregate } = built
  const base = `${t.detachment.id}/${t.period.code}`
  const stamp = () => `unsigned-${Date.now()}-${randomUUID()}.pdf`
  const pdfPath = `${base}/${type}/${stamp()}`
  const withSupplement = type === 'payroll' && aggregate.beyond.length > 0
  const suppPath = withSupplement ? `${base}/beyond_12h/${stamp()}` : null
  // Both PDFs are rendered before the first upload, so a render failure leaves nothing in storage.
  const buffer = await renderDmcBuffer(props)
  const sb = suppPath ? await renderBeyondTwelveBuffer(props.title, props.branchName, t.period.code, props.periodStartLabel, props.periodEndLabel, aggregate.beyond) : null
  const up = await admin.storage.from('dmc-documents').upload(pdfPath, buffer, { contentType: 'application/pdf', upsert: false })
  if (up.error) return { kind: 'fail', error: MSG.failed }
  if (suppPath) {
    const su = await admin.storage.from('dmc-documents').upload(suppPath, sb, { contentType: 'application/pdf', upsert: false })
    if (su.error) {
      await discard(admin, [pdfPath])
      return { kind: 'fail', error: MSG.failed }
    }
  }
  const items = toLineItems('', aggregate.guards).map(({ dmc_document_id: _unused, ...rest }) => rest)
  const { error } = await admin.rpc('sa_save_dmc', {
    p_actor: t.userId, p_client_id: t.client.id, p_detachment_id: t.detachment.id, p_period_id: t.period.id, p_period_code: t.period.code,
    p_period_start: t.period.start, p_period_end: t.period.end, p_period_type: type, p_expected_fingerprint: built.fingerprint,
    p_pdf_path: pdfPath, p_render_props: toDmcSnapshot(props), p_group_label: String(props.storeGroup), p_prepared_by_name: t.userName,
    p_line_items: items, p_supplement_pdf_path: suppPath,
  })
  if (error) return { kind: 'code', code: String(error.code ?? ''), message: String(error.message ?? ''), paths: suppPath ? [pdfPath, suppPath] : [pdfPath] }
  return { kind: 'saved' }
}

/** Final print: reprint the saved copy, or (closed period, nothing saved) render, save once through sa_save_dmc and open it. */
// authz-ok: delegates to resolveSaDmcTarget in lib/dmc/sa-dmc-gate.ts, which calls requireSAScope and the SQL ownership rule
export async function printFinalSaDmc(input: Input): Promise<{ ok: true; data: SaDmcFinalData } | Fail> {
  const v = validate(input)
  if (!v) return { ok: false, error: MSG.invalid }
  const t = await resolveSaDmcTarget({ clientKey: v.clientKey, detachmentId: v.detachmentId, periodCode: v.periodCode })
  if (!t.ok) return { ok: false, error: t.error }
  const target = t.data
  if (target.period.start !== v.periodStart || target.period.end !== v.periodEnd) return { ok: false, error: MSG.invalid }
  const rl = await gate('default_server_action', `user:${target.userId}`, { userId: target.userId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  const admin = createAdminClient() as any
  try {
    const existing = await presentExisting(target, v.periodType, admin)
    if (existing) return existing

    // No saved copy: only a CLOSED period may be saved (fail-closed lock read; a failed read says so).
    const lock = await periodLockState(target.supabase, target.detachment.id, target.period.end)
    if (lock === 'unknown') return { ok: false, error: periodLockMessage(lock)! }
    if (lock !== 'closed') return { ok: false, error: MSG.notClosed }

    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await saveOnce(target, v.periodType, admin)
      if (r.kind === 'fail') return { ok: false, error: r.error }
      if (r.kind === 'code' && NOT_SAVED_CODES.includes(r.code)) await discard(admin, r.paths)
      if (r.kind === 'saved' || r.code === '23505') {
        // Saved by us, or by the press that won the race: both end on the saved copy.
        const again = await presentExisting(target, v.periodType, admin)
        if (r.kind === 'saved') revalidate(v.clientKey)
        return again ?? { ok: false, error: MSG.mismatch }
      }
      if (r.code === 'EWD01') continue
      if (r.code === '42501') return { ok: false, error: /conflict/.test(r.message) ? MSG.mismatch : MSG.cantSave }
      return { ok: false, error: MSG.failed }
    }
    return { ok: false, error: MSG.stale }
  } catch (e) {
    if (e instanceof DmcSourceReadError) return { ok: false, error: MSG.read }
    console.error('[sa-dmc] final print failed', { detachment_id: v.detachmentId, period_code: v.periodCode, period_type: v.periodType })
    return { ok: false, error: MSG.failed }
  }
}

function revalidate(clientKey: SaDmcClientKey) {
  revalidatePath(`/dashboard/reports/securityassistant/${clientKey}/dtr/dmc`)
  revalidatePath('/dashboard/admin/manhour/dmc')
}

/** documentId = the sheet the form displayed (a Regenerate in another tab must not move the scan onto the new sheet); clientSubmissionId = one id per submit, kept across retries. */
export type SaSignedScanInput = Input & { documentId: string; clientSubmissionId: string; signedByName: string; signedAt: string; fileBase64: string }

/** A real calendar day (2026-02-30 matches the shape but is no date): the same round trip validPeriodParams uses. */
function isRealYmd(v: string): boolean {
  try { return addDaysPHT(v, 0) === v } catch { return false }
}

/**
 * Attach the signed paper copy to the store's SAVED live payroll / billing DMC (#2508). Gate = resolveSaDmcTarget (requireSAScope + the SQL
 * ownership rule), then the same rate limit as the print; the bytes must really be a PDF / PNG / JPEG within 3 MB; the file goes up with the
 * service client and dmc_attach_signed_scan (service_role only, explicit actor) re-checks ownership, writes the history and the sheet in one
 * transaction. An earlier copy is never removed: only the object this call just uploaded is deleted, and only when the database proved it wrote nothing.
 */
// authz-ok: delegates to resolveSaDmcTarget in lib/dmc/sa-dmc-gate.ts, which calls requireSAScope and the SQL ownership rule
export async function uploadSaSignedScan(input: SaSignedScanInput): Promise<{ ok: true; data: { scanId: string; replaced: boolean; repeat: boolean } } | Fail> {
  const v = validate(input)
  if (!v) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  const f = input as Partial<SaSignedScanInput>
  const name = typeof f.signedByName === 'string' ? f.signedByName.trim() : ''
  if (!name || name.length > SIGNED_SCAN_NAME_MAX) return { ok: false, error: SIGNED_SCAN_MSG.needName }
  if (typeof f.signedAt !== 'string' || !DATE_RE.test(f.signedAt) || !isRealYmd(f.signedAt)) return { ok: false, error: SIGNED_SCAN_MSG.badDate }
  if (typeof f.documentId !== 'string' || f.documentId === '' || typeof f.clientSubmissionId !== 'string' || !UUID_RE.test(f.clientSubmissionId)) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  if (typeof f.fileBase64 !== 'string' || f.fileBase64.length === 0) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  if (f.fileBase64.length > SIGNED_SCAN_MAX_BASE64_CHARS) return { ok: false, error: SIGNED_SCAN_MSG.tooBig }
  const t = await resolveSaDmcTarget({ clientKey: v.clientKey, detachmentId: v.detachmentId, periodCode: v.periodCode })
  if (!t.ok) return { ok: false, error: t.error }
  const target = t.data
  if (target.period.start !== v.periodStart || target.period.end !== v.periodEnd) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  const rl = await gate('default_server_action', `user:${target.userId}`, { userId: target.userId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  const bytes = Buffer.from(f.fileBase64, 'base64')
  if (bytes.length > SIGNED_SCAN_MAX_BYTES) return { ok: false, error: SIGNED_SCAN_MSG.tooBig }
  const ext = sniffSignedScanType(bytes)
  if (!ext) return { ok: false, error: SIGNED_SCAN_MSG.badType }
  try {
    const { data: doc, error } = await target.supabase.from('dmc_documents').select('id, sign_method, period_type, client_id, period_start, period_end, pdf_path, created_at, prepared_by_name')
      .eq('detachment_id', target.detachment.id).eq('period_code', target.period.code).eq('period_type', v.periodType).is('voided_at', null).maybeSingle()
    if (error) return { ok: false, error: MSG.check }
    if (!doc) return { ok: false, error: SIGNED_SCAN_MSG.noDoc }
    // the sheet the SA printed, not whatever is live now (a Regenerate since then makes this form stale), and the page's own mismatch / bad-path rule
    if (doc.id !== f.documentId) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
    const btn = saDmcButtons({
      periodStatus: target.period.status,
      target: { clientId: target.client.id, start: target.period.start, end: target.period.end, detachmentId: target.detachment.id, periodCode: target.period.code },
      liveDocs: [doc as LiveDoc],
    }).find((b) => b.type === v.periodType)
    if (btn?.problem === 'mismatch') return { ok: false, error: MSG.mismatch }
    if (btn?.problem === 'bad-path') return { ok: false, error: MSG.incomplete }
    if (doc.sign_method === 'digital') return { ok: false, error: SIGNED_SCAN_MSG.digital }
    const r = await attachSignedScan({
      admin: createAdminClient(), actorId: target.userId, source: 'sa', doc: { id: doc.id, detachment_id: target.detachment.id, period_code: target.period.code, period_type: v.periodType }, bytes, ext, signedByName: name, signedAt: signedDateToIso(f.signedAt), clientSubmissionId: f.clientSubmissionId,
    })
    if (!r.ok) {
      return { ok: false, error: r.reason === 'upload' ? SIGNED_SCAN_MSG.upload : r.reason === 'refused' ? SIGNED_SCAN_MSG.cantAttach : r.reason === 'invalid' ? SIGNED_SCAN_MSG.badDate : r.reason === 'superseded' ? SIGNED_SCAN_MSG.superseded : r.reason === 'mismatch' ? SIGNED_SCAN_MSG.mismatch : SIGNED_SCAN_MSG.failed }
    }
    // a repeat is the retry of an upload that already committed (and already announced itself)
    if (!r.data.repeat) await notifyDmcSignedBySa({ detachmentId: target.detachment.id, periodCode: target.period.code, periodType: v.periodType, documentId: doc.id, replaced: r.data.replaced })
    revalidate(v.clientKey)
    revalidatePath(`/dashboard/admin/manhour/dmc/${target.detachment.id}/${target.period.code}`)
    return { ok: true, data: r.data }
  } catch {
    console.error('[sa-dmc] signed copy failed', { detachment_id: v.detachmentId, period_code: v.periodCode, period_type: v.periodType })
    return { ok: false, error: SIGNED_SCAN_MSG.failed }
  }
}

/** A short-lived link to one history copy of this store's DMC: the same scope check as the upload, the row read with the SA's own session (RLS), the link minted with the service client. */
// authz-ok: delegates to resolveSaDmcTarget in lib/dmc/sa-dmc-gate.ts, which calls requireSAScope and the SQL ownership rule
export async function viewSaSignedScan(input: Input & { scanId: string }): Promise<{ ok: true; data: { url: string } } | Fail> {
  const v = validate(input)
  const scanId = (input as { scanId?: unknown } | null)?.scanId
  if (!v || typeof scanId !== 'string' || !UUID_RE.test(scanId)) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  const t = await resolveSaDmcTarget({ clientKey: v.clientKey, detachmentId: v.detachmentId, periodCode: v.periodCode })
  if (!t.ok) return { ok: false, error: t.error }
  const target = t.data
  if (target.period.start !== v.periodStart || target.period.end !== v.periodEnd) return { ok: false, error: SIGNED_SCAN_MSG.invalid }
  const rl = await gate('default_server_action', `user:${target.userId}`, { userId: target.userId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  try {
    const { data: scan, error } = await target.supabase.from('dmc_signed_scans').select('id, path, document_id').eq('id', scanId).maybeSingle()
    if (error) return { ok: false, error: MSG.check }
    if (!scan) return { ok: false, error: SIGNED_SCAN_MSG.view }
    const { data: doc, error: dErr } = await target.supabase.from('dmc_documents').select('detachment_id, period_code, period_type').eq('id', scan.document_id).maybeSingle()
    if (dErr) return { ok: false, error: MSG.check }
    const path = String(scan.path ?? '')
    if (!doc || doc.detachment_id !== target.detachment.id || doc.period_code !== target.period.code || !SA_DMC_TYPES.includes(doc.period_type)
      || !path.startsWith(`${target.detachment.id}/${target.period.code}/`) || path.includes('..')) return { ok: false, error: SIGNED_SCAN_MSG.view }
    const { data, error: sErr } = await (createAdminClient() as any).storage.from('dmc-documents').createSignedUrl(path, 300)
    if (sErr || !data?.signedUrl) return { ok: false, error: SIGNED_SCAN_MSG.view }
    return { ok: true, data: { url: data.signedUrl as string } }
  } catch {
    console.error('[sa-dmc] signed copy link failed', { detachment_id: v.detachmentId, period_code: v.periodCode })
    return { ok: false, error: SIGNED_SCAN_MSG.view }
  }
}
