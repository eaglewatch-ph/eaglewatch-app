// lib/supabase/chunked-in.ts
//
// Helper for running a PostgREST `.in(col, ids)` filter over a large id list
// WITHOUT tripping the URL-length truncation documented in CLAUDE.md
// ("Don't stuff 100+ UUIDs into .in()/.or() — Vercel silently truncates the
// URL and the query returns wrong results"). Splits the ids into fixed-size
// chunks, runs each chunk's query (the caller supplies the builder so any
// table / column / extra filters work), and flattens the rows.
//
// Chunks run in parallel — a handful of small round-trips instead of one
// oversized (silently-truncated) request. De-duplication is the caller's job
// if the same id can match multiple rows.
//
// ── Which helper to use ─────────────────────────────────────────────────────
//
//   selectInChunks     chunks the filter only. Swallows per-chunk errors
//                      (a failed chunk contributes no rows). Fine for the
//                      small, best-effort reads that already use it.
//
//   selectAllInChunks  chunks the filter AND pages each chunk through
//                      `fetchAllRows`, and THROWS on any error. Use this for
//                      anything whose row count matters — a chunked read that
//                      silently drops a failed chunk has exactly the same
//                      symptom as the truncation bug it was meant to fix.
//
// Both are needed because PostgREST imposes two independent caps that compose:
// URL length (fixed by chunking the id list) and a 1000-row ceiling per
// response regardless of `.limit()` (fixed by paging inside each chunk).

import { fetchAllRows, type FetchAllRowsOptions } from '@/lib/dashboard/fetch-all-rows'

/** Default chunk size. 50 keeps each request's id list well under any
 *  proxy URL-length limit while minimizing round-trips. */
export const IN_CHUNK_SIZE = 50

/** Split an id list into `size`-length batches. */
export function chunkIds(ids: string[], size: number = IN_CHUNK_SIZE): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size))
  return out
}

/**
 * Run `runChunk` once per chunk of `ids` and return all rows concatenated.
 *
 * @param ids        the full id list (any length; deduped by the caller)
 * @param runChunk   builds + awaits the query for one chunk; returns the
 *                   PostgREST `{ data }` shape
 * @param chunkSize  ids per request (default 50)
 */
export async function selectInChunks<T>(
  ids: string[],
  runChunk: (chunk: string[]) => PromiseLike<{ data: T[] | null }>,
  chunkSize: number = IN_CHUNK_SIZE,
): Promise<T[]> {
  if (ids.length === 0) return []
  if (ids.length <= chunkSize) {
    const { data } = await runChunk(ids)
    return data ?? []
  }
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += chunkSize) {
    chunks.push(ids.slice(i, i + chunkSize))
  }
  const results = await Promise.all(chunks.map((c) => runChunk(c)))
  return results.flatMap((r) => r.data ?? [])
}

/** Chunked `.in()` read that THROWS on any per-chunk query error, unlike
 *  `selectInChunks` (which swallows errors → `data ?? []`, the right default
 *  for advisory callers but wrong for paths that must fail loud). Runs
 *  chunks in parallel like `selectInChunks`. Used by the anomaly rule's
 *  employees-status fetch and the chase loaders' document-records read (same
 *  fail-loud requirement). */
export async function selectInChunksStrict<T>(
  ids: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runChunk: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: any; status?: number }>,
  chunkSize: number = IN_CHUNK_SIZE,
): Promise<T[]> {
  if (ids.length === 0) return []
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += chunkSize) chunks.push(ids.slice(i, i + chunkSize))
  const results = await Promise.all(chunks.map((c) => runChunk(c)))
  for (const r of results) {
    if (r.error) throw new Error(r.error.message)
    // An error-less status 0 reply is a network failure, not an empty chunk (same contract as fetchAllRows).
    if (r.status === 0) throw new Error('Request never reached the server')
  }
  return results.flatMap((r) => r.data ?? [])
}

/**
 * Chunk an `.in(col, ids)` filter AND page each chunk to completion.
 *
 * `buildChunkQuery` must return a FRESH query builder each call (Supabase
 * builders are thenable and single-use) with the chunk's ids already applied
 * as the `.in()` filter, plus whatever other filters and ordering the caller
 * needs. It must NOT apply `.range()` / `.limit()` — paging is this helper's
 * job.
 *
 * Errors propagate (via `fetchAllRows`) rather than degrading to fewer rows,
 * which is the whole point: a silently short result set is indistinguishable
 * from the URL-truncation bug being fixed here.
 *
 * @param ids     the full id list (any length; deduped by the caller)
 * @param opts.chunkSize  ids per request (default `IN_CHUNK_SIZE`)
 * @param opts.concurrency chunks in flight at once (default 6)
 * @param opts.tiebreak   unique sort key for stable offset paging; forwarded
 *                        to `fetchAllRows`, which defaults it to `'id'`.
 *                        Relations with no `id` column MUST pass their PK.
 */
export async function selectAllInChunks<T>(
  ids: string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildChunkQuery: (chunk: string[]) => any,
  opts: { chunkSize?: number; pageSize?: number; concurrency?: number } & FetchAllRowsOptions = {},
): Promise<T[]> {
  if (ids.length === 0) return []
  const { chunkSize = IN_CHUNK_SIZE, pageSize = 1000, concurrency = CHUNK_CONCURRENCY, ...fetchOpts } = opts
  const chunks = chunkIds(ids, chunkSize)
  const batches = await runWindowed(chunks, concurrency, (chunk) =>
    fetchAllRows<T>(() => buildChunkQuery(chunk), pageSize, fetchOpts),
  )
  return batches.flat()
}

/** Calls in flight at once inside `selectAllInChunks` (and other `runWindowed` callers) — matches CHUNK_WINDOW in
 *  lib/employees/pii-lookup.ts and fetchPool in lib/slot-linking/load.ts. An unbounded
 *  Promise.all fired ~100 service-role reads at once for 5,000 ids. */
export const CHUNK_CONCURRENCY = 6

/** Map `items` through `fn` with at most `limit` calls in flight. Results keep
 *  input order; the first rejection rejects the whole run and no further item starts. */
export async function runWindowed<I, O>(items: I[], limit: number, fn: (item: I) => Promise<O>): Promise<O[]> {
  const out = new Array<O>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch (e) {
        failed = true
        throw e
      }
    }
  }
  // NaN / non-finite / < 1 would start zero workers and return [] silently: use the default window.
  const window = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : CHUNK_CONCURRENCY
  await Promise.all(Array.from({ length: Math.max(1, Math.min(window, items.length)) }, worker))
  return out
}
