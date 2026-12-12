import { randomUUID } from 'node:crypto'
import { renderBeyondTwelveBuffer } from '@/lib/dmc/render'
import type { BeyondTwelveCase } from '@/lib/dmc/types'

// The over-12-hours supplement (period_type 'beyond_12h') rides with its payroll
// DMC (extra E12): generating payroll creates it (or rebuilds a leftover live one), regenerating payroll replaces
// it, regenerating billing never touches it. Server-only: it renders a PDF and
// writes storage + dmc_documents.

const GENERATE_REBUILD_REASON = 'Replaced on generate: its payroll sheet was no longer live'
const GENERATE_VOID_REASON = 'Voided on generate: no day over 12 hours any more and its payroll sheet was no longer live'

export type SupplementAction = 'none' | 'void' | 'replace' | 'create'

/** What to do with the live supplement, given the cases the fresh payroll chart found. */
export function planSupplement(liveSupplementId: string | null, beyondCount: number): SupplementAction {
  if (liveSupplementId == null) return beyondCount > 0 ? 'create' : 'none'
  return beyondCount > 0 ? 'replace' : 'void'
}

export type RefreshBeyondSupplementArgs = {
  /** The payroll `dmc_documents` row this supplement belongs to (the one generate/regenerate just inserted): the RPC refuses when it is no longer live. */
  payrollId: string
  detachmentId: string
  clientId: string
  periodCode: string
  periodStart: string
  periodEnd: string
  title: string
  branchName: string
  periodStartLabel: string
  periodEndLabel: string
  beyond: BeyondTwelveCase[]
  preparedBy: string
  reviewedBy: string | null
  groupLabel: string
  reason: string
  /** The signed-in user: `created_by` of a created row, `p_actor` of the RPC. */
  actorId: string
  mode: 'generate' | 'regenerate'
  /** generate only: `created_at` of the payroll row generateDmc just inserted. A live supplement not older than it belongs to a newer regenerate and is left alone. */
  payrollCreatedAt?: string | null
}

export type RefreshBeyondSupplementResult = {
  action: SupplementAction
  supplementId: string | null
  error: string | null
  /** true only when the RPC succeeded with 'replace' or 'void' on a live supplement that was already signed: the admin must be told. */
  replacedSigned?: boolean
  /** true when the replace/void went through but whether the superseded row had been signed could not be read back: the admin is told to check. */
  signedUnknown?: boolean
}

/**
 * Bring the over-12h supplement in line with a freshly built payroll chart.
 * Never throws: every supabase `.error` is read and returned for the caller to
 * fold into its audit event. The PDF is uploaded BEFORE the old sheet is voided,
 * so a failed upload leaves the old sheet live.
 *
 * `sb` is the user-session client (the RPC checks auth.uid()); `admin`
 * is the service-role client used only for the storage upload.
 */
export async function refreshBeyondSupplement(
  sb: any,
  admin: any,
  args: RefreshBeyondSupplementArgs,
): Promise<RefreshBeyondSupplementResult> {
  let action: SupplementAction = 'none'
  let supplementId: string | null = null
  try {
    // Look for a live supplement in BOTH modes. A fresh generate can still find one (the payroll
    // sheet may have been voided on its own): by then generateDmc has inserted the new payroll row
    // (unique live index), so that supplement is an orphan built from old hours. Generate rebuilds
    // it exactly like a regenerate: live + cases replaces it, live + no cases voids it (a signed
    // one too: it stays in history), via planSupplement below. A generate has no user reason, so
    // it records a fixed one.
    const generating = args.mode === 'generate'
    const { data: live, error: liveErr } = await sb
      .from('dmc_documents')
      .select('id, created_at, signed_at')
      .eq('detachment_id', args.detachmentId)
      .eq('period_code', args.periodCode)
      .eq('period_type', 'beyond_12h')
      .is('voided_at', null)
      .maybeSingle()
    if (liveErr) return { action, supplementId, error: `Supplement lookup failed: ${liveErr.message}` }
    const liveId: string | null = live?.id ?? null
    const liveWasSigned = liveId != null && !!live?.signed_at
    // A client can sign this same row (same id) after the read above and before the RPC locks it, e.g. while the
    // replacement PDF uploads: the RPC only compares the id. So after a successful replace/void the now-superseded row
    // is read again (signing needs it live, so the value is final). A failed or row-less re-read is NOT "unsigned": it is reported as unknown.
    const signedState = async (): Promise<{ replacedSigned: true } | { signedUnknown: true } | Record<string, never>> => {
      if (liveWasSigned) return { replacedSigned: true }
      if (liveId == null) return {}
      try {
        const { data, error } = await sb.from('dmc_documents').select('signed_at').eq('id', liveId).maybeSingle()
        if (error) return { signedUnknown: true }
        if (!data) return { signedUnknown: true }
        return data.signed_at ? { replacedSigned: true } : {}
      } catch {
        return { signedUnknown: true }
      }
    }

    // The orphan is older than the payroll row this generate just inserted. A newer one was built by a
    // Regenerate that completed after that insert, from corrected hours this generate never saw: leave it.
    // (An unreadable timestamp also leaves it alone.)
    if (generating && liveId != null) {
      const supAt = Date.parse(live?.created_at ?? '')
      const payAt = Date.parse(args.payrollCreatedAt ?? '')
      if (!(supAt < payAt)) return { action: 'none', supplementId, error: null }
    }

    action = planSupplement(liveId, args.beyond.length)
    if (action === 'none') return { action, supplementId, error: null }
    const reason = !generating ? args.reason : action === 'void' ? GENERATE_VOID_REASON : GENERATE_REBUILD_REASON

    // Void, replace and create all go through dmc_refresh_beyond_supplement: ONE transaction that locks the
    // payroll row and the live supplement, refuses (EWD01 'stale') when either is no longer what this call saw
    // (the payroll sheet was voided, or a concurrent Regenerate made a newer supplement while we rendered), and
    // otherwise voids/inserts. App-side re-reads only narrow that window; the RPC closes it.
    const callRpc = async (pdfPath: string | null) => {
      const { data, error } = await sb.rpc('dmc_refresh_beyond_supplement', {
        p_payroll_id: args.payrollId,
        p_expected_live_id: liveId,
        p_action: action,
        p_pdf_path: pdfPath,
        p_reason: action === 'create' ? null : reason,
        p_actor: args.actorId,
        p_prepared_by_name: args.preparedBy,
        p_reviewed_by_name: args.reviewedBy || null,
        p_group_label: args.groupLabel, // metadata only: no render_props on a supplement
      })
      return { id: (data as string | null) ?? null, error }
    }

    if (action === 'void') {
      const { id, error } = await callRpc(null)
      if (error) return { action, supplementId: liveId, error: error.message }
      return { action, supplementId: id ?? liveId, error: null, ...(await signedState()) }
    }

    // 'replace' | 'create' — render + upload first, so a failed upload leaves the old sheet live.
    const buffer = await renderBeyondTwelveBuffer(
      args.title,
      args.branchName,
      args.periodCode,
      args.periodStartLabel,
      args.periodEndLabel,
      args.beyond,
    )
    const pdfPath = `${args.detachmentId}/${args.periodCode}/beyond_12h/unsigned-${Date.now()}-${randomUUID()}.pdf`
    const { error: upErr } = await admin.storage
      .from('dmc-documents')
      .upload(pdfPath, buffer, { contentType: 'application/pdf', upsert: false })
    if (upErr) return { action, supplementId: liveId, error: `Upload failed: ${upErr.message}` }

    const { id, error } = await callRpc(pdfPath)
    if (error) return { action, supplementId: liveId, error: error.message }
    return { action, supplementId: id, error: null, ...(action === 'replace' ? await signedState() : {}) }
  } catch (e) {
    return { action, supplementId, error: e instanceof Error ? e.message : 'Supplement refresh failed' }
  }
}
