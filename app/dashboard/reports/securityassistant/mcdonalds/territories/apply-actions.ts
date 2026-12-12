'use server'
// app/dashboard/reports/securityassistant/mcdonalds/territories/apply-actions.ts
//
// Server actions for APPLYING an SA territory proposal (PR C): `previewApply` (a dry run that writes nothing) and
// `applyProposal` (the real run, which must carry the `diff_hash` the admin confirmed on screen). Same gates, in the same
// order, as ./actions.ts, and each export is its own POST endpoint (h13), so each runs the pair FIRST:
//   - requireAdmin()                       the admin tier
//   - requireSectionEdit('reports-sa')     the section, so a read-only classification is refused
// Denials THROW. Only then does anything read the input or touch the database.
//
// `sa_territory_apply` is SECURITY DEFINER and executable by service_role only, so it runs on the admin client with
// `p_actor` = the VERIFIED session user id, never anything from the input; the SQL re-checks the actor. Its jsonb answer
// goes through a typed parser (lib/sa-territories/apply.ts); a shape it does not know is the fixed retry line, never
// function text. An RPC error is also the fixed retry line (the code is logged, the message is not shown).
//
// Expected states (busy, refused rows, diff_changed, already applied, discarded) are DATA the dialog explains, returned as
// `{ ok: true, data }`. Audit metadata is ids, counts and the diff hash only: no names or labels.
import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/uuid'
import { isDiffHash, parseApplyOutcome, type ApplyOutcome } from '@/lib/sa-territories/apply'

// Apply changes who covers a store, which the Manpower page, the DMC (DTR) scope, the Dashboard and this tab all read.
// The proposal carries its own client and this action takes no client input, so both clients' pages are revalidated.
const REVALIDATE_PATHS = [
  '/dashboard/reports/securityassistant/mcdonalds/manpower',
  '/dashboard/reports/securityassistant/mcdonalds/dtr',
  '/dashboard/reports/securityassistant/mcdonalds/dashboard',
  '/dashboard/reports/securityassistant/mcdonalds/territories',
  '/dashboard/reports/securityassistant/planet-sports/manpower',
  '/dashboard/reports/securityassistant/planet-sports/dtr',
  '/dashboard/reports/securityassistant/planet-sports/dashboard',
  '/dashboard/reports/securityassistant/planet-sports/territories',
] as const

const PREVIEW_RETRY_TEXT = 'Could not check the changes. Please try again.'
const APPLY_RETRY_TEXT =
  'Could not apply the proposal. Refresh the page to see whether it went through, then try again if it did not.'
const BAD_INPUT = { error: 'That request was not valid. Refresh the page and try again.' } as const

export type ApplyActionResult = { ok: true; data: ApplyOutcome } | { error: string }

type Authorized = { userId: string } | { error: string }

/** The gate pair, then the rate limit. Throws on a denial; returns `{ error }` only for a rate-limited caller. */
async function authorize(): Promise<Authorized> {
  await requireAdmin()
  const section = await requireSectionEdit('reports-sa')
  if (!section.ok) throw new Error(section.error)
  if (!section.access.isAdmin) throw new Error('Forbidden: admin role required')
  const userId = section.access.userId
  const limit = await gate('sa_territory_edit', `user:${userId}`, { userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'sa_territory_edit').message }
  return { userId }
}

function isRedirect(e: unknown): boolean {
  return typeof (e as { digest?: unknown } | null)?.digest === 'string' && (e as { digest: string }).digest.startsWith('NEXT_REDIRECT')
}

async function callApply(args: Record<string, unknown>): Promise<{ data: unknown; code: string | null; failed: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- hand-written Database type has no entry for this RPC (repo pattern)
  const res = await (createAdminClient() as any).rpc('sa_territory_apply', args)
  return { data: res.data ?? null, code: res.error?.code ?? null, failed: Boolean(res.error) }
}

/** Dry run: the exact changes (and the `diff_hash` to confirm) or the reasons the proposal cannot be applied. Writes nothing. */
export async function previewApply(input: { proposalId: string }): Promise<ApplyActionResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_INPUT
  const proposalId = input.proposalId

  try {
    const res = await callApply({
      p_actor: auth.userId,
      p_proposal_id: proposalId,
      p_dry_run: true,
      p_expected_diff_hash: null,
    })
    if (res.failed) {
      console.error('[sa-territories] apply preview failed', { code: res.code ?? 'unknown' })
      return { error: PREVIEW_RETRY_TEXT }
    }
    const outcome = parseApplyOutcome(res.data)
    // A dry run can answer a diff, refusals, busy, discarded, not found or "already applied"; anything else is not trusted.
    if (!outcome || outcome.kind === 'diff_changed' || (outcome.kind === 'applied' && !outcome.alreadyApplied)) {
      console.error('[sa-territories] apply preview returned an unexpected shape')
      return { error: PREVIEW_RETRY_TEXT }
    }
    return { ok: true, data: outcome }
  } catch (e) {
    if (isRedirect(e)) throw e
    console.error('[sa-territories] apply preview failed', { error: e })
    return { error: PREVIEW_RETRY_TEXT }
  }
}

/** The real run: `expectedDiffHash` is the hash of the diff the admin was shown; the SQL refuses with `diff_changed` if it moved. */
export async function applyProposal(input: { proposalId: string; expectedDiffHash: string }): Promise<ApplyActionResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId) || !isDiffHash(input?.expectedDiffHash)) return BAD_INPUT
  const { proposalId, expectedDiffHash } = input

  try {
    const res = await callApply({
      p_actor: auth.userId,
      p_proposal_id: proposalId,
      p_dry_run: false,
      p_expected_diff_hash: expectedDiffHash,
    })
    if (res.failed) {
      console.error('[sa-territories] apply failed', { code: res.code ?? 'unknown' })
      return { error: APPLY_RETRY_TEXT }
    }
    const outcome = parseApplyOutcome(res.data)
    if (!outcome || outcome.kind === 'preview') {
      console.error('[sa-territories] apply returned an unexpected shape')
      return { error: APPLY_RETRY_TEXT }
    }
    if (outcome.kind === 'applied') {
      // Only a run that wrote something is audited; a repeat call ("already applied") changed nothing.
      if (!outcome.alreadyApplied) {
        await logAuditEvent({
          action: AUDIT_ACTIONS.saTerritory.proposal_applied,
          resourceType: 'sa_territory_proposal',
          resourceId: proposalId,
          metadata: {
            proposalId,
            storesChanged: outcome.result.storesChanged,
            storesAlreadyInPlace: outcome.result.storesAlreadyInPlace,
            diffHash: outcome.result.diffHash,
          },
        })
      }
      for (const path of REVALIDATE_PATHS) revalidatePath(path)
    }
    return { ok: true, data: outcome }
  } catch (e) {
    if (isRedirect(e)) throw e
    console.error('[sa-territories] apply failed', { error: e })
    return { error: APPLY_RETRY_TEXT }
  }
}
