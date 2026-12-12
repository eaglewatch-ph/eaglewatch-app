// lib/uir/scope.ts
// Resolves the client-hard-scoped store/detachment id sets for a UIR section,
// intersected with the viewer's accessible scope. Shared by the queue page
// (page.tsx), the Approved and Compliance pages, and getUirSectionIds so
// "select all N matching" sees exactly the same rows the queue renders.
//
// Every UIR surface reached from a client tab bar is scoped this way. A UIR is
// anchored on EITHER store_id or detachment_id (often only one of the two), so
// both id sets are always resolved and every query matches on either.
import 'server-only'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { NAMED_UIR_CLIENT_NAMES } from '@/lib/uir/sections'

/** A UUID that matches nothing, used when a client row can't be resolved. */
export const NO_CLIENT_SENTINEL = '00000000-0000-0000-0000-000000000000'

export type ClientUirScope = {
  /** `clients.id` for a single-client section; null for the catch-all. */
  clientId: string | null
  /** True for the catch-all section (`clientName: null`), whose client
   *  predicate is "not one of the sectioned clients" rather than an equality. */
  isCatchAll: boolean
  /** Catch-all only: the client ids that own a section, which it excludes. */
  excludedClientIds: string[]
  /** Every store belonging to the client (ignores viewer scope). */
  clientStoreIdsAll: string[]
  /** Every detachment belonging to the client (ignores viewer scope). */
  clientDetachmentIdsAll: string[]
  /** Client stores ∩ viewer scope (admins get the full client list). */
  storeIds: string[]
  /** Client detachments ∩ viewer scope (admins get the full client list). */
  detachmentIds: string[]
}

export type UirSectionAccess = {
  isAdmin: boolean
  storeIds: string[]
  detachmentIds: string[]
}

/** Outcome of the checked resolver: a scope, or "a lookup failed — do not read". */
export type ClientUirScopeResult = { ok: true; scope: ClientUirScope } | { ok: false }

/**
 * Resolve the store/detachment id sets for one client's UIR section, intersected with the viewer's scope.
 *
 * Stores are collected from BOTH `stores.client_id` and
 * `stores.detachment_id ∈ client detachments`. Neither alone is sufficient on
 * live data: 26 McDonald's stores carry no `detachment_id`, and all 57 Planet
 * Sports stores carry none — a detachment-only derivation returns zero PS
 * stores, which silently empties the whole section.
 *
 * A failed lookup is reported (`{ ok: false }`), never swallowed: any `.error` (or throw) on the clients / detachments /
 * stores reads would otherwise become "no restriction" (catch-all: `excludedClientIds = []` makes `applyUirClientFilter`
 * apply NO client filter) or "an empty client". Every caller fails CLOSED on it. A client row that legitimately does not
 * exist (no error, no row) stays `ok` with the empty scope.
 */
export async function resolveClientUirScopeChecked(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  access: UirSectionAccess,
  clientName: string | null,
): Promise<ClientUirScopeResult> {
  try {
    if (clientName === null) {
      const { data: namedRows, error: namedErr } = await supabase
        .from('clients').select('id').in('name', NAMED_UIR_CLIENT_NAMES)
      if (namedErr) throw new Error('uir scope: named clients read failed', { cause: namedErr })
      const excludedClientIds = ((namedRows ?? []) as Array<{ id: string }>).map((r) => r.id)

      const notExcluded = <T extends { or: (c: string) => T }>(q: T): T =>
        excludedClientIds.length === 0
          ? q
          : q.or(`client_id.is.null,client_id.not.in.(${excludedClientIds.join(',')})`)

      const [detRes, storeRes] = await Promise.all([
        notExcluded(supabase.from('detachments').select('id')),
        notExcluded(supabase.from('stores').select('id')),
      ])
      if (detRes?.error || storeRes?.error) {
        throw new Error('uir scope: catch-all detachments/stores read failed', { cause: detRes?.error ?? storeRes?.error })
      }
      const clientDetachmentIdsAll = ((detRes?.data ?? []) as Array<{ id: string }>).map((r) => r.id)
      const clientStoreIdsAll = ((storeRes?.data ?? []) as Array<{ id: string }>).map((r) => r.id)
      const detSet = new Set(clientDetachmentIdsAll)
      const storeSet = new Set(clientStoreIdsAll)
      return {
        ok: true,
        scope: {
          clientId: null,
          isCatchAll: true,
          excludedClientIds,
          clientStoreIdsAll,
          clientDetachmentIdsAll,
          storeIds: access.isAdmin ? clientStoreIdsAll : access.storeIds.filter((id) => storeSet.has(id)),
          detachmentIds: access.isAdmin ? clientDetachmentIdsAll : access.detachmentIds.filter((id) => detSet.has(id)),
        },
      }
    }

    const { data: clientRow, error: clientErr } = await supabase
      .from('clients').select('id').eq('name', clientName).maybeSingle()
    if (clientErr) throw new Error('uir scope: client read failed', { cause: clientErr })
    const clientId = (clientRow?.id as string | undefined) ?? null
    if (!clientId) {
      // No error and no row: the client genuinely does not exist, so the section is empty (not unavailable).
      return {
        ok: true,
        scope: {
          clientId: null, isCatchAll: false, excludedClientIds: [],
          clientStoreIdsAll: [], clientDetachmentIdsAll: [], storeIds: [], detachmentIds: [],
        },
      }
    }

    const { data: detRows, error: detErr } = await supabase
      .from('detachments').select('id').eq('client_id', clientId)
    if (detErr) throw new Error('uir scope: detachments read failed', { cause: detErr })
    const clientDetachmentIdsAll = ((detRows ?? []) as Array<{ id: string }>).map((r) => r.id)

    // selectAllInChunks throws on any chunk error, so the chunked read below is checked too.
    const [directStoreRows, detStoreRows] = await Promise.all([
      supabase.from('stores').select('id').eq('client_id', clientId),
      selectAllInChunks<{ id: string; client_id: string | null }>(
        clientDetachmentIdsAll,
        (chunk: string[]) => supabase.from('stores').select('id, client_id').in('detachment_id', chunk),
      ),
    ])
    if (directStoreRows?.error) throw new Error('uir scope: stores read failed', { cause: directStoreRows.error })
    const clientStoreIdsAll = Array.from(new Set([
      ...((directStoreRows?.data ?? []) as Array<{ id: string }>).map((r) => r.id),
      // #2844: a store under this client's detachment joins only when it has no client of its own (or this one); a store carrying ANOTHER explicit client
      // belongs to that client's queue (the picker, uir_queue_section and uir_scope_count admit a detachment-less UIR by store id alone). The catch-all
      // above has no detachment arm, so it never lists such a store; the shortfall RPCs take the client as p_client_id, not from this list.
      ...detStoreRows.filter((r) => r.client_id == null || r.client_id === clientId).map((r) => r.id),
    ]))

    const clientDetachmentIdSet = new Set(clientDetachmentIdsAll)
    const clientStoreIdSet = new Set(clientStoreIdsAll)
    return {
      ok: true,
      scope: {
        clientId, isCatchAll: false, excludedClientIds: [],
        clientStoreIdsAll, clientDetachmentIdsAll,
        storeIds: access.isAdmin ? clientStoreIdsAll : access.storeIds.filter((id) => clientStoreIdSet.has(id)),
        detachmentIds: access.isAdmin ? clientDetachmentIdsAll : access.detachmentIds.filter((id) => clientDetachmentIdSet.has(id)),
      },
    }
  } catch (error) {
    console.error('[uir-scope] lookup failed', { error })
    return { ok: false }
  }
}

/**
 * The same client predicate as applyUirClientFilter, as the client args of the shortfall RPCs (uir_shortfall_by_guard / _by_day): those admit rows by the
 * viewer's scope alone and filter the row's resolved client separately, so a caller that omits these gets NO client filter. An empty exclude list = no filter.
 */
export function uirClientRpcParams(
  scope: Pick<ClientUirScope, 'clientId' | 'isCatchAll' | 'excludedClientIds'>,
): { p_client_id: string | null; p_exclude_client_ids: string[] | null } {
  if (!scope.isCatchAll) return { p_client_id: scope.clientId ?? NO_CLIENT_SENTINEL, p_exclude_client_ids: null }
  return { p_client_id: null, p_exclude_client_ids: scope.excludedClientIds }
}

/**
 * Apply the section's client predicate to a PostgREST query over any relation
 * carrying `client_id` (`guard_uirs`, `v_uir_shortfall_daily`).
 *
 * Single-client sections get one indexed equality. The catch-all gets a
 * two-arm `.or()` over just the sectioned client ids (two UUIDs today) rather
 * than the ~89 clients it actually covers — the short filter is the negative
 * one, which also keeps it well clear of the URL-truncation threshold.
 */
export function applyUirClientFilter<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Q extends { eq: (c: string, v: string) => Q; or: (c: string) => Q },
>(q: Q, scope: Pick<ClientUirScope, 'clientId' | 'isCatchAll' | 'excludedClientIds'>): Q {
  if (!scope.isCatchAll) {
    // A missing client row falls back to a sentinel that matches nothing.
    return q.eq('client_id', scope.clientId ?? NO_CLIENT_SENTINEL)
  }
  // Nothing to exclude ⇒ the catch-all legitimately covers every row.
  if (scope.excludedClientIds.length === 0) return q
  // The `is.null` arm matters: `NOT IN` drops NULLs, and a UIR whose client
  // could not be derived is exactly what this section exists to surface.
  return q.or(`client_id.is.null,client_id.not.in.(${scope.excludedClientIds.join(',')})`)
}
