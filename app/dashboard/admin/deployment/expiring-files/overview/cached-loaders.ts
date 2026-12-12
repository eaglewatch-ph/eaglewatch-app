// app/dashboard/admin/deployment/expiring-files/overview/cached-loaders.ts
//
// Request-scoped (React `cache()`) wrappers over the loaders more than one
// Overview section needs. The tab streams: each section is its own async
// component under <Suspense>, so several of them ask for the same thing
// (batches, the type maps, the expiring strip, the due-by-month series, the
// history). `cache()` makes the second and later callers share the first
// caller's in-flight promise, so splitting the tab into sections does not
// multiply queries.
//
// `cache()` keys on argument IDENTITY: every parameter here is a primitive
// (a PHT date string, a detachment id, a number), never a fresh Map/object —
// and the type maps are fetched INSIDE the wrapper rather than passed in.
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { getDoc201TypeMap, getDoc201EventTypeMap } from '@/lib/doc201/read'
import { MEDICAL_HORIZON_MONTHS } from '@/lib/doc201/medical-reader'
import { loadChainSaGroups } from '@/lib/doc201/sa-grouping-server'
import {
  getCommittedBatchesResult, getTypeIdByKey, loadDueByMonth, loadExpiredHistory, loadExpiringStrip, loadRankedByDetachment,
} from './queries'

/** The Overview plots the whole 12-batch run; the movement summary slices the newest pair itself. */
export const OVERVIEW_BATCH_LIMIT = 12

/** ONE batches query per request: the list (`[]` on a failed read) for the shell and most panels, and the `failed` flag for Movement summary. */
export const getCommittedBatchesResultCached = cache(() => getCommittedBatchesResult(OVERVIEW_BATCH_LIMIT))

export const getCommittedBatchesCached = cache(async () => (await getCommittedBatchesResultCached()).batches)

/** Record readers take the seven-type map: Security License dates live on employees, so counting its records too would double-count. */
export const getTypeMapCached = cache(async () => getDoc201TypeMap(await createClient()))

/** ONLY the Renewed (event) reader takes the event map, which adds Security License so licence renewals read as LESC, not NBI. */
export const getEventTypeMapCached = cache(async () => getDoc201EventTypeMap(await createClient()))

export const getTypeIdByKeyCached = cache(async () => getTypeIdByKey(await getTypeMapCached()))

export const loadExpiringStripCached = cache(async (today: string) =>
  loadExpiringStrip(today, await getTypeMapCached()))

/** Shared by the due-by-month calendar and the capacity planner (whose horizon is MEDICAL_HORIZON_MONTHS, the loader's default 12). */
export const loadDueByMonthCached = cache((today: string) => loadDueByMonth(today, MEDICAL_HORIZON_MONTHS))

/** `detachmentId` null = company-wide; the scoped table, the scope notice and the company comparison share one call each. */
export const loadExpiredHistoryCached = cache((today: string, detachmentId: string | null) =>
  loadExpiredHistory(today, detachmentId))

/** The league table (and its fail-closed `{ ok: false }`): ONE RPC per request for the By detachment table, the headline tile and the jump-nav count. */
export const loadRankedByDetachmentCached = cache((today: string) => loadRankedByDetachment(today))

/** Chain-store SA groups (clients with gapless_store_groups), shared by the by-detachment table and the Hard copies card. No arguments: it is
 *  the same answer for every row either table lists. */
export const loadChainSaGroupsCached = cache(async () => loadChainSaGroups(await createClient()))
