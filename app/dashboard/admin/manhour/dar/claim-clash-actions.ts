// app/dashboard/admin/manhour/dar/claim-clash-actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { createClient } from '@/lib/supabase/server';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { isUuid } from '@/lib/uuid';
import { gate, rateLimitError } from '@/lib/rate-limit/wrap';
import { withDeadlockRetry } from '@/lib/dar/db-error';
import { isMissingFunction } from '@/lib/dar/closed-hold-text';
import { resolveRpcArgs, resolveErrorMessage, GONE, NOT_ALLOWED as HOLD_NOT_ALLOWED, COULD_NOT_SAVE, type ClosedHoldAction } from '@/lib/dar/closed-cell-holds';

export type ClaimClashAction = 'holder' | 'attempt' | 'allow_closed' | 'seen';
const ACTIONS: readonly string[] = ['holder', 'attempt', 'allow_closed', 'seen'];

export type ResolveClaimClashInput = {
  clashId: string;
  /** holder = Count at A / Keep at A · attempt = Count at B (a recorded decision: pay moves when B files) · allow_closed = Allow the move · seen = Done / Close. */
  action: ClaimClashAction;
  /** The clash's `version` the dialog was opened on: a repeat attempt or a changed holder bumps it. */
  expectedVersion: number;
  /** The DAR line the dialog named as the one that counts the guard now (null = it showed none); a different live holder is refused. */
  expectedHolderEntryId: string | null;
  /** Allow the move only: exactly the closed sites the admin was shown and confirmed (the database refuses if the set changed). Null for every other action. */
  expectedClosedSiteIds: string[] | null;
};

export type ResolveClaimClashOutcome =
  'count_at_holder' | 'count_at_attempt' | 'closed_stale' | 'already_filed' | 'holder_changed' | 'allow_closed' | 'seen';

export type ResolveClaimClashResult =
  | {
      ok: true;
      resolution: ResolveClaimClashOutcome;
      /** A repeat Allow: the set was already allowed, nothing changed. */
      unchanged: boolean;
      /** False when nobody received the notice (the blocked supervisor's account is gone). */
      notified: boolean;
      /** Allow the move: B's own payroll for the day is closed, so B's supervisor cannot submit; an admin files B's report. */
      attemptClosed: boolean;
      attemptSiteName: string;
      attemptDarHref: string;
    }
  // `refresh` = the list on screen is stale: the caller reloads it (and asks again where it still applies).
  | { error: string; refresh?: boolean };

const NOT_ALLOWED = 'You do not have permission to change this.';
const NOT_ON_LIST = 'Someone already sorted this one, or the other site has filed it. The list has been refreshed.';

export async function resolveClaimClash(input: ResolveClaimClashInput): Promise<ResolveClaimClashResult> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION axis on top of it (see saveDARDraft).
    await requireAdmin();
    const editGate = await requireSectionEdit('manhour');
    if (!editGate.ok) return { error: editGate.error };
    const sites = input.expectedClosedSiteIds;
    if (
      !isUuid(input.clashId) || !ACTIONS.includes(input.action)
      || !Number.isInteger(input.expectedVersion)
      || !(input.expectedHolderEntryId === null || isUuid(input.expectedHolderEntryId))
      || (input.action === 'allow_closed'
          ? !(Array.isArray(sites) && sites.length > 0 && sites.every(isUuid))
          : sites !== null)
    ) return { error: 'Something is off with this request. Reload the page and try again.' };

    // The SESSION client: the resolver is a definer RPC that checks admin tier + Manhour edit for auth.uid() itself.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { error: NOT_ALLOWED };
    // Same bucket as the DMC conflict resolver: an admin decision that changes a payroll line.
    const limit = await gate('dmc_conflict_resolve', `user:${user.id}`, { userId: user.id });
    if (!limit.allowed) return { error: rateLimitError(limit, 'dmc_conflict_resolve').message };
    // Authoritative facts for the result and the audit row come from the same gated list the page reads, never from the client.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: list, error: listErr } = await (supabase as any).rpc('dar_open_claim_clashes');
    if (listErr) {
      if (listErr.code === '42501') return { error: NOT_ALLOWED };
      console.error('[dar/claim-clash] list before resolve failed', { code: listErr.code, error: listErr });
      return { error: 'Could not check this one. Please try again.' };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const clash = ((list ?? []) as any[]).find(c => c.id === input.clashId);
    if (!clash) return { error: NOT_ON_LIST, refresh: true };
    const attemptSiteName = (clash.attempt_detachment_name as string | null) ?? 'the other site';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // One RPC, one transaction: a deadlock (40P01) rolls it back whole, and the expected-version check makes the repeat safe.
    const { data, error } = await withDeadlockRetry(async () => await (supabase as any).rpc('dar_resolve_claim_clash', {
      p_clash_id: input.clashId,
      p_action: input.action,
      p_expected_version: input.expectedVersion,
      p_expected_holder_entry: input.expectedHolderEntryId,
      p_expected_closed_sites: input.action === 'allow_closed' ? input.expectedClosedSiteIds : null,
    }), { label: 'dar-resolve-claim-clash', deadlockOnly: true });
    if (error) {
      switch (error.code) {
        case 'P0001': return { error: NOT_ON_LIST.replace('the other site', attemptSiteName), refresh: true };
        case 'EWT01':
          return input.action === 'allow_closed'
            ? { error: 'The payroll periods changed. The list has been refreshed: check it and allow again.', refresh: true }
            : { error: 'This changed while you were looking. The list has been refreshed.', refresh: true };
        case 'P0002': return { error: 'That one is no longer on the list. The list has been refreshed.', refresh: true };
        case '42501': return { error: NOT_ALLOWED };
        default:
          console.error('[dar/claim-clash] resolve failed', { code: error.code, error });
          return { error: 'Could not save that choice. Please try again.' };
      }
    }
    const resolution = (data?.resolution ?? 'closed_stale') as ResolveClaimClashOutcome;
    const unchanged = data?.unchanged === true;

    // holder_changed changed no pay and the clash is still open; a repeat Allow changed nothing: nothing to audit, the list reloads.
    if (resolution !== 'holder_changed' && !unchanged) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.dar.claim_clash_resolved,
        resourceType: 'dar_claim_clashes',
        resourceId: input.clashId,
        metadata: {
          guard_id: clash.guard_id,
          work_date: clash.work_date,
          holder_detachment_id: clash.current_holder_detachment_id ?? clash.holder_detachment_id,
          attempt_detachment_id: clash.attempt_detachment_id,
          resolution,
          action: input.action,
          // Count at B is a recorded decision: the pay moves later, when B files.
          ...(resolution === 'count_at_attempt' ? { pending: true } : {}),
          ...(resolution === 'allow_closed' ? { closed_sites: input.expectedClosedSiteIds } : {}),
        },
      }).catch(() => {});
    }
    revalidatePath('/dashboard/admin/manhour/dar');
    // The "Guards on two reports" banner on each involved site's own DAR page for that day (holder, attempt, kept-cell site).
    const reportSites = new Set<string>([clash.holder_detachment_id, clash.current_holder_detachment_id, clash.attempt_detachment_id, clash.cell_detachment_id].filter((x): x is string => typeof x === 'string' && x !== ''));
    for (const siteId of reportSites) revalidatePath(`/dashboard/admin/manhour/dar/${siteId}/${clash.work_date}`);
    return {
      ok: true,
      resolution,
      unchanged,
      notified: data?.notified === true,
      attemptClosed: data?.attempt_closed === true,
      attemptSiteName,
      attemptDarHref: `/dashboard/admin/manhour/dar/${clash.attempt_detachment_id}/${clash.work_date}`,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    console.error('[dar/claim-clash] resolve threw', { error: e });
    return { error: 'Could not save that choice. Please try again.' };
  }
}

// ── Closed-pay holds (#2968 PR 2): the decision on a DAR line held because it would have overwritten a closed-payroll time record at another site. ──

export type ResolveClosedCellHoldInput = {
  holdId: string;
  /** keep = Keep at A · count = Count at B (changes closed pay when a site is closed) · close = Already sorted. */
  action: ClosedHoldAction;
  /** The hold's token the row was listed with: the database refuses if the cell, the line or the hold changed since. */
  expectedToken: string;
  /** Count only: exactly the closed sites the admin was shown and confirmed (the database compares them as a set). Null for Keep and Close. */
  expectedClosedSiteIds: string[] | null;
};

export type ResolveClosedCellHoldResult =
  | { ok: true; outcome: string; notified: boolean; bSiteName: string; bDarHref: string; guardName: string }
  | { error: string; refresh?: boolean };

/**
 * The database does the deciding AND the audit (one audit_log row inside the resolver's transaction, P1-7): this action only gates, retries a deadlock once,
 * and maps every refusal to a sentence. No app-side audit.
 */
export async function resolveClosedCellHold(input: ResolveClosedCellHoldInput): Promise<ResolveClosedCellHoldResult> {
  try {
    await requireAdmin();
    const editGate = await requireSectionEdit('manhour');
    if (!editGate.ok) return { error: editGate.error };
    const sites = input.expectedClosedSiteIds;
    const args = isUuid(input.holdId) && (sites === null || (Array.isArray(sites) && sites.every(isUuid)))
      ? resolveRpcArgs({ holdId: input.holdId, action: input.action, expectedToken: input.expectedToken, expectedClosedSiteIds: sites })
      : null;
    if (!args) return { error: 'Something is off with this request. Reload the page and try again.' };

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { error: HOLD_NOT_ALLOWED };
    // Same bucket as the claim-clash resolver: an admin decision that changes a payroll line.
    const limit = await gate('dmc_conflict_resolve', `user:${user.id}`, { userId: user.id });
    if (!limit.allowed) return { error: rateLimitError(limit, 'dmc_conflict_resolve').message };
    // Names for the result come from the same gated list the tab reads, never from the client.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: list, error: listErr } = await (supabase as any).rpc('dar_closed_cell_holds');
    if (listErr) {
      if (listErr.code === '42501') return { error: HOLD_NOT_ALLOWED };
      if (isMissingFunction(listErr.code)) return { error: GONE, refresh: true };
      console.error('[dar/closed-hold] list before resolve failed', { code: listErr.code, error: listErr });
      return { error: 'Could not check this one. Please try again.' };
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hold = ((list ?? []) as any[]).find(h => h.id === input.holdId);
    if (!hold) return { error: GONE, refresh: true };

    // A deadlock (the flag recompute touches other guards' cells at the same site-day) is retried once; the loser rolled back whole.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await withDeadlockRetry(async () => await (supabase as any).rpc('dar_resolve_closed_cell_hold', args), 'dar-resolve-closed-cell-hold');
    if (error) {
      if (!resolveErrorMessage(error.code).refresh && error.code !== '42501') console.error('[dar/closed-hold] resolve failed', { code: error.code, error });
      return resolveErrorMessage(error.code);
    }
    revalidatePath('/dashboard/admin/manhour/dar');
    return {
      ok: true,
      outcome: String(data?.outcome ?? ''),
      notified: data?.notified === true,
      bSiteName: (hold.b_detachment_name as string | null) ?? 'the other site',
      bDarHref: `/dashboard/admin/manhour/dar/${hold.b_detachment_id}/${hold.work_date}`,
      guardName: (hold.guard_name as string | null) ?? 'The guard',
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    console.error('[dar/closed-hold] resolve threw', { error: e });
    return { error: COULD_NOT_SAVE };
  }
}
