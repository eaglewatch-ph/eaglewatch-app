// lib/dmc/signed-scan-attach.ts
// The one server path that attaches a signed copy (the SA action and the admin uploadSignedScan both end here): upload the file with the
// service client, then call dmc_attach_signed_scan (service_role only, explicit actor, one transaction). Server-only and NOT a 'use server'
// module: it has no authorization of its own, so each caller gates first and names the actor.
import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { readClientHints } from '@/lib/audit-log'
import { SIGNED_SCAN_CONTENT_TYPE, signedScanPath, type SignedScanExt } from './signed-scan'

export type AttachSignedScanInput = {
  /** The service-role client (storage + the function). */
  admin: any
  actorId: string
  source: 'sa' | 'admin'
  doc: { id: string; detachment_id: string; period_code: string; period_type: string }
  bytes: Buffer
  ext: SignedScanExt
  signedByName: string
  /** Anything Postgres reads as a timestamptz (the SA action sends noon PHT of the picked date). */
  signedAt: string
  /** One id per submit of the upload form, kept across its retries: the function answers a second call with the first result (repeat). */
  clientSubmissionId: string
}
export type AttachSignedScanResult =
  | { ok: true; data: { scanId: string; replaced: boolean; repeat: boolean } }
  | { ok: false; reason: 'upload' | 'refused' | 'invalid' | 'failed' | 'superseded' | 'mismatch' }

// The codes the function (or PostgREST's cast of its arguments) raises BEFORE any write: the transaction rolled back, so the file just
// uploaded is an orphan. Any other code (a failure reported at commit time, 08007 / 40003 ...) or none (network, gateway) may still have
// committed, so the file is kept: deleting it would break a record that exists.
const NOT_WRITTEN_CODES = ['42501', '22023', '23505', '22007', '22008', 'EWD02']

/** Removes ONLY the object this attempt uploaded, never an earlier copy (best effort: a failed removal leaves the orphan it would have left anyway). */
async function discard(admin: any, path: string) {
  try {
    const { error } = await admin.storage.from('dmc-documents').remove([path])
    if (error) console.error('[signed-scan] orphan upload cleanup failed')
  } catch {
    console.error('[signed-scan] orphan upload cleanup failed')
  }
}

export async function attachSignedScan(i: AttachSignedScanInput): Promise<AttachSignedScanResult> {
  const sha = createHash('sha256').update(i.bytes).digest('hex')
  const path = signedScanPath({
    detachmentId: i.doc.detachment_id, periodCode: i.doc.period_code, periodType: i.doc.period_type, ext: i.ext, nowMs: Date.now(), nonce: randomUUID(),
  })
  const up = await i.admin.storage.from('dmc-documents').upload(path, i.bytes, { contentType: SIGNED_SCAN_CONTENT_TYPE[i.ext], upsert: false })
  if (up.error) return { ok: false, reason: 'upload' }

  // the function writes the audit row in its own transaction, so it gets the request's ip / user agent the way logAuditEvent would stamp them
  const { ip, userAgent } = await readClientHints(undefined)
  const { data, error } = await i.admin.rpc('dmc_attach_signed_scan', {
    p_actor: i.actorId, p_document_id: i.doc.id, p_source: i.source, p_path: path, p_sha256: sha, p_signed_by_name: i.signedByName, p_signed_at: i.signedAt, p_ip: ip, p_user_agent: userAgent,
    p_client_submission_id: i.clientSubmissionId,
  })
  if (error) {
    const code = String(error.code ?? '')
    if (NOT_WRITTEN_CODES.includes(code)) await discard(i.admin, path)
    console.error('[signed-scan] attach failed', { document_id: i.doc.id, source: i.source, code })
    return { ok: false, reason: code === '42501' ? 'refused' : code === 'EWD02' ? 'mismatch' : code === '22023' || code === '22007' || code === '22008' ? 'invalid' : 'failed' }
  }
  const row = (data ?? {}) as { scan_id?: string; replaced?: boolean; repeat?: boolean; superseded?: boolean }
  // A retry of an upload that a later copy has since replaced: nothing was written, this attempt's object is the orphan, and the newer copy stays on file.
  if (row.superseded === true) {
    await discard(i.admin, path)
    return { ok: false, reason: 'superseded' }
  }
  // A successful call always carries the scan id; without one the write is unconfirmed, so the file is kept and nothing is announced.
  if (typeof row.scan_id !== 'string' || row.scan_id === '') {
    console.error('[signed-scan] attach returned no scan id', { document_id: i.doc.id, source: i.source })
    return { ok: false, reason: 'failed' }
  }
  // A retry of an upload that already committed: the first call's file is the record, this attempt's object is the orphan.
  if (row.repeat === true) await discard(i.admin, path)
  return { ok: true, data: { scanId: row.scan_id, replaced: row.replaced === true, repeat: row.repeat === true } }
}
