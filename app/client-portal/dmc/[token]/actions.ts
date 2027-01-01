'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { isTokenUsable } from '@/lib/dmc/sign-token'
import { buildDmcProps } from '@/lib/dmc/render'
import { propsForStoredDoc } from '@/lib/dmc/snapshot'
import { DmcSourceReadError } from '@/lib/dmc/source-read-error'
import { renderSignedDmcBuffer } from '@/lib/dmc/render'
import { parseSignatureDataUrl, reencodeSignaturePng, type NormalizedSignature } from '@/lib/dmc/signature-image'
import { logAuditEvent } from '@/lib/audit-log'
import { headers } from 'next/headers'
import { createHash } from 'node:crypto'

type SignResult = { ok: true; data: { signed: number } } | { ok: false; error: string }

const UNREADABLE = "A document could not be read or saved and is still unsigned — please contact your payroll administrator before closing this page."

// Stamp one already-generated unsigned doc with the signature, store it.
// 'skipped' = nothing to do (already signed, voided, gone, or signed meanwhile by another signer); 'unreadable' = the document could not be read
// or its signature could not be saved (a failed read, upload or update; a legacy doc whose DTR could not be read), so it is still unsigned.
async function removeUploads(admin: ReturnType<typeof createAdminClient>, paths: string[]) {
  try {
    const { error } = await admin.storage.from('dmc-documents').remove(paths)
    if (error) console.error('[dmc-sign] orphan upload cleanup failed')
  } catch {
    console.error('[dmc-sign] orphan upload cleanup failed')
  }
}

async function stampOne(
  admin: ReturnType<typeof createAdminClient>,
  docId: string,
  signature: NormalizedSignature,
  signedByName: string,
  ip: string,
  ua: string,
): Promise<'signed' | 'skipped' | 'unreadable'> {
  const { data: doc, error: docErr } = await admin.from('dmc_documents')
    .select('id, detachment_id, client_id, period_code, period_type, period_start, period_end, signed_at, voided_at, prepared_by_name, reviewed_by_name, render_props')
    .eq('id', docId)
    .maybeSingle()
  if (docErr) return 'unreadable'
  if (!doc || doc.voided_at || doc.signed_at) return 'skipped'

  // pii-read: service-role — no login: both callers pass createAdminClient() after validating the signing token
  const { data: client } = await admin
    .from('clients')
    .select('name, dmc_portal_signatory_name')
    .eq('id', doc.client_id)
    .maybeSingle()

  const signatoryName = signedByName || (client as any)?.dmc_portal_signatory_name || ''

  // beyond_12h docs ride with the payroll sheet and have no signature block —
  // mark them signed without re-rendering.
  let renderSource: 'snapshot' | 'live' | null = null
  if (doc.period_type !== 'beyond_12h') {
    // D5: sign the chart that was reviewed at generation; only a legacy row (no snapshot)
    // is rendered from live DTR.
    let resolved: Awaited<ReturnType<typeof propsForStoredDoc>>
    try {
    resolved = await propsForStoredDoc((doc as any).render_props, () => buildDmcProps(admin as any, {
      detachmentId: doc.detachment_id,
      clientName: (client as any)?.name ?? '',
      periodCode: doc.period_code,
      periodStart: doc.period_start,
      periodEnd: doc.period_end,
      periodType: (doc.period_type === 'billing' ? 'billing' : 'payroll'),
      preparedBy: (doc as any).prepared_by_name ?? '',
      reviewedBy: (doc as any).reviewed_by_name ?? '',
      approvedBy: '',
    }).then((r) => r.props))
    } catch (e) {
      // A legacy row rendered live whose DTR could not be read completely is not signed (no clean zero-hours chart is stamped).
      if (e instanceof DmcSourceReadError) return 'unreadable'
      throw e
    }
    const { props, source } = resolved
    renderSource = source

    const buffer = await renderSignedDmcBuffer(props, signature.dataUrl, signatoryName)
    const sha = createHash('sha256').update(buffer).digest('hex')
    const ts = Date.now()
    const signedPath = `${doc.detachment_id}/${doc.period_code}/${doc.period_type}/signed-${ts}.pdf`
    const sigPath = `${doc.detachment_id}/${doc.period_code}/${doc.period_type}/signature-${ts}.png`

    const upPdf = await admin.storage.from('dmc-documents').upload(signedPath, buffer, { contentType: 'application/pdf', upsert: false })
    if (upPdf.error) return 'unreadable'
    const upSig = await admin.storage.from('dmc-documents').upload(sigPath, signature.png, { contentType: 'image/png', upsert: false })
    if (upSig.error) {
      await removeUploads(admin, [signedPath])
      return 'unreadable'
    }

    const { data: changed, error: updErr } = await admin.from('dmc_documents').update({
      signed_pdf_path: signedPath,
      signed_pdf_sha256: sha,
      signature_image_path: sigPath,
      sign_method: 'digital',
      signed_at: new Date().toISOString(),
      signed_by_name: signedByName,
      signed_by_ip: ip,
      signed_by_ua: ua,
      updated_at: new Date().toISOString(),
    }).eq('id', docId).is('signed_at', null).is('voided_at', null).select('id')
    // An update error may or may not have applied, so the uploads stay; no row changed = another signer won, so ours are orphans.
    if (updErr) return 'unreadable'
    if (!changed || changed.length === 0) {
      await removeUploads(admin, [signedPath, sigPath])
      return 'skipped'
    }
  } else {
    // beyond_12h: mark signed without re-rendering
    const { data: changed, error: updErr } = await admin.from('dmc_documents').update({
      sign_method: 'digital',
      signed_at: new Date().toISOString(),
      signed_by_name: signedByName,
      signed_by_ip: ip,
      signed_by_ua: ua,
      updated_at: new Date().toISOString(),
    }).eq('id', docId).is('signed_at', null).is('voided_at', null).select('id')
    if (updErr) return 'unreadable'
    if (!changed || changed.length === 0) return 'skipped'
  }

  void logAuditEvent({
    action: 'dmc.signed',
    resourceType: 'dmc_documents',
    resourceId: docId,
    metadata: {
      sign_method: 'digital', signed_by_name: signedByName, via: 'portal',
      // Proves which path signed it: the frozen snapshot, or a live render (legacy row).
      ...(renderSource ? { render_source: renderSource } : {}),
    },
  }).catch(() => {})

  return 'signed'
}

async function validateToken(admin: ReturnType<typeof createAdminClient>, token: string) {
  const { data: tok } = await admin.from('dmc_sign_tokens').select('*').eq('token', token).maybeSingle()
  if (!tok || !isTokenUsable(tok as { expires_at: string; revoked_at: string | null }, new Date())) return null
  return tok
}

// authz-ok: token-scoped — validateToken() checks dmc_sign_tokens revoked_at/expires_at server-side; the token is 244 random bits from two v4 UUIDs, generated in public.dmc_issue_sign_token (20270120130050); the document is re-verified against the token's client_id/period_code.
export async function signDmc(input: {
  token: string
  documentId: string
  signatureDataUrl: string
  signedByName: string
  confirmed: boolean
}): Promise<SignResult> {
  if (!input.confirmed) return { ok: false, error: 'Please confirm before signing.' }
  if (!input.signatureDataUrl) return { ok: false, error: 'Please draw your signature first.' }
  if (!input.signedByName.trim()) return { ok: false, error: 'Please type your name.' }
  // The data URL is client-supplied: react-pdf <Image> would FETCH an http(s)
  // src server-side (SSRF). Cheap format/size checks now; the pixel decode +
  // re-encode waits until the token checks out (no image work for strangers).
  const rawSignature = parseSignatureDataUrl(input.signatureDataUrl)
  if (!rawSignature) return { ok: false, error: 'Invalid signature.' }

  const admin = createAdminClient()
  const tok = await validateToken(admin, input.token)
  if (!tok) return { ok: false, error: 'This signing link is no longer valid.' }

  const h = await headers()
  const ip = (h.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown'
  const ua = h.get('user-agent') ?? 'unknown'

  // Ensure the doc belongs to this token's (client, period)
  const { data: doc } = await admin
    .from('dmc_documents')
    .select('client_id, period_code')
    .eq('id', input.documentId)
    .maybeSingle()
  if (!doc || (doc as any).client_id !== (tok as any).client_id || (doc as any).period_code !== (tok as any).period_code)
    return { ok: false, error: 'Document not in this signing session.' }

  const signature = await reencodeSignaturePng(rawSignature)
  if (!signature) return { ok: false, error: 'Invalid signature.' }

  const outcome = await stampOne(admin, input.documentId, signature, input.signedByName.trim(), ip, ua)
  await admin.from('dmc_sign_tokens').update({ last_seen_at: new Date().toISOString() }).eq('token', input.token)
  if (outcome === 'unreadable') return { ok: false, error: UNREADABLE }
  return outcome === 'signed' ? { ok: true, data: { signed: 1 } } : { ok: false, error: 'Document already signed or unavailable.' }
}

// authz-ok: token-scoped — same validation; the query is filtered by the token's own client_id/period_code, so the holder can only sign documents in that (client, period).
export async function signAllDmc(input: {
  token: string
  signatureDataUrl: string
  signedByName: string
  confirmed: boolean
}): Promise<SignResult> {
  if (!input.confirmed) return { ok: false, error: 'Please confirm before signing.' }
  if (!input.signatureDataUrl) return { ok: false, error: 'Please draw your signature first.' }
  if (!input.signedByName.trim()) return { ok: false, error: 'Please type your name.' }
  // The data URL is client-supplied: react-pdf <Image> would FETCH an http(s)
  // src server-side (SSRF). Cheap format/size checks now; the pixel decode +
  // re-encode waits until the token checks out (no image work for strangers).
  const rawSignature = parseSignatureDataUrl(input.signatureDataUrl)
  if (!rawSignature) return { ok: false, error: 'Invalid signature.' }

  const admin = createAdminClient()
  const tok = await validateToken(admin, input.token)
  if (!tok) return { ok: false, error: 'This signing link is no longer valid.' }

  const h = await headers()
  const ip = (h.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown'
  const ua = h.get('user-agent') ?? 'unknown'

  // Read the WHOLE pending list before signing anything (signing changes signed_at, which this filter uses). One unpaged read
  // stops at PostgREST's 1,000-row cap and would leave the rest unsigned. Page by id (keyset), not by offset: the filter is a
  // set that shrinks as other signers sign, and an offset would then shift a document past the page boundary.
  const PAGE = 1000
  const pending: Array<{ id: string }> = []
  for (let lastId: string | null = null; ; ) {
    let q = admin
      .from('dmc_documents')
      .select('id')
      .eq('client_id', (tok as any).client_id)
      .eq('period_code', (tok as any).period_code)
      .is('voided_at', null)
      .is('signed_at', null)
      .order('id', { ascending: true })
      .limit(PAGE)
    if (lastId) q = q.gt('id', lastId)
    const { data, error, status } = await q
    // A failed list (error, or a network failure resolved as status 0) is not "nothing pending": report it instead of a
    // success with zero signed.
    if (error || status === 0) return { ok: false, error: UNREADABLE }
    const page = (data ?? []) as Array<{ id: string }>
    pending.push(...page)
    if (page.length < PAGE) break
    lastId = page[page.length - 1].id
  }
  let signed = 0
  let unreadable = 0
  if (pending.length > 0) {
    const signature = await reencodeSignaturePng(rawSignature)
    if (!signature) return { ok: false, error: 'Invalid signature.' }
    for (const d of pending) {
      const outcome = await stampOne(admin, d.id, signature, input.signedByName.trim(), ip, ua)
      if (outcome === 'signed') signed++
      else if (outcome === 'unreadable') unreadable++
    }
  }
  await admin.from('dmc_sign_tokens').update({ last_seen_at: new Date().toISOString() }).eq('token', input.token)
  if (unreadable > 0) return { ok: false, error: `${signed} of ${signed + unreadable} documents signed. ${UNREADABLE}` }
  return { ok: true, data: { signed } }
}
