import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { mintShareToken } from '@/lib/sharing/mint-share-token'

export type ShareScope = 'ci' | 'uir' | 'inspection'
export type ShareTarget = { scope: ShareScope; resourceId: string; resourceKind?: string | null }
export type IssuedShareToken = { token: string; expiresAt: string; lastSeenAt: string | null; minted: boolean }
type Result<T> = { ok: true; data: T } | { ok: false; error: string }

const TABLE: Record<ShareScope, string> = {
  ci: 'ci_share_tokens', uir: 'uir_share_tokens', inspection: 'inspection_share_tokens',
}

/**
 * Issue the single live public token for a resource in ONE transaction
 * (public.issue_share_token, under a per-resource advisory lock).
 *
 * `replaceToken: null` = Create / email-time ensure: a usable live token is
 * returned as-is (`minted: false`), so a concurrent second "Create" is shown
 * the first one instead of revoking it. `replaceToken: '<shown token>'` =
 * Regenerate, compare-and-swap: rotates only if that token is still the live
 * one; if someone else rotated first, their token comes back with
 * `minted: false`. Callers must gate the user first — this uses the service role.
 */
export async function issueShareToken(
  target: ShareTarget,
  opts: { expiresAt: string; createdBy: string | null; replaceToken: string | null },
): Promise<Result<IssuedShareToken>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('issue_share_token', {
    p_scope: target.scope,
    p_resource_kind: target.resourceKind ?? null,
    p_resource_id: target.resourceId,
    p_token: mintShareToken(),
    p_expires_at: opts.expiresAt,
    p_created_by: opts.createdBy,
    p_replace_token: opts.replaceToken,
  })
  const row = Array.isArray(data) ? data[0] : null
  if (error || !row) {
    if (error) console.error('[share-token] issue failed', { scope: target.scope, error })
    else console.error('[share-token] issue returned no row', { scope: target.scope })
    return { ok: false, error: 'Could not create the share link — try again.' }
  }
  return {
    ok: true,
    data: { token: row.out_token, expiresAt: row.out_expires_at, lastSeenAt: row.out_last_seen_at ?? null, minted: row.out_minted },
  }
}

/**
 * Push the live token's expiry forward. A single conditional UPDATE
 * (`expires_at < new`), so a concurrent shorter extension can never overwrite
 * a longer one, and a revoke that lands between read and write wins.
 */
export async function extendShareToken(
  target: ShareTarget,
  expiresAt: string,
): Promise<Result<{ token: string; oldExpiresAt: string; expiresAt: string }>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const table = TABLE[target.scope]
  // An inspection token is keyed by (kind, id); without a kind there is nothing to find.
  if (target.scope === 'inspection' && !target.resourceKind)
    return { ok: false, error: 'No live share link to extend. Create one first.' }
  let q = admin.from(table).select('token, expires_at')
  q = target.scope === 'ci' ? q.eq('critical_incident_id', target.resourceId)
    : target.scope === 'uir' ? q.eq('uir_id', target.resourceId)
    : q.eq('resource_kind', target.resourceKind).eq('resource_id', target.resourceId)
  const { data: tok, error: lookupErr } = await q.is('revoked_at', null).maybeSingle()
  if (lookupErr) {
    console.error('[share-token] extend lookup failed', { scope: target.scope, error: lookupErr })
    return { ok: false, error: 'Could not extend the share link — try again.' }
  }
  if (!tok?.token) return { ok: false, error: 'No live share link to extend. Create one first.' }

  const { data: updated, error } = await admin.from(table)
    .update({ expires_at: expiresAt })
    .eq('token', tok.token)
    .is('revoked_at', null)
    .lt('expires_at', expiresAt)
    .select('token, expires_at')
  if (error) {
    console.error('[share-token] extend failed', { scope: target.scope, error })
    return { ok: false, error: 'Could not extend the share link — try again.' }
  }
  if (!Array.isArray(updated) || updated.length === 0)
    return { ok: false, error: 'Pick a date later than the current expiry.' }
  return { ok: true, data: { token: tok.token, oldExpiresAt: tok.expires_at, expiresAt } }
}
