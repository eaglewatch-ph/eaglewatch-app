// lib/pagasa/fetch.ts
import 'server-only'
import { parsePagasa } from './parse'
import { quietStatus, type PagasaStatus } from './types'

// PAGASA's server-rendered Severe Weather Bulletin page — the source the parser
// (lib/pagasa/parse.ts) was finalized against (it contains the wind-signal table).
// All source-specific knowledge stays in parse.ts; this file only does IO.
const SOURCE_URL = 'https://www.pagasa.dost.gov.ph/tropical-cyclone/severe-weather-bulletin'
const TIMEOUT_MS = 4000 // bounds cold-start latency: the storm anomaly runs on the admin dashboard's anomaly fan-out; PAGASA's CDN normally answers <1s, so 4s is generous while capping a slow/hung upstream
const TTL_MS = 15 * 60 * 1000 // 15-min in-process memo (per serverless instance)

let memo: { at: number; status: PagasaStatus } | null = null

type Deps = { fetchImpl?: typeof fetch; now?: () => number }

export async function fetchPagasaStatus(deps: Deps = {}): Promise<PagasaStatus> {
  const now = deps.now ?? Date.now
  const doFetch = deps.fetchImpl ?? fetch
  const nowMs = now()

  if (memo && nowMs - memo.at < TTL_MS) return memo.status

  const fetchedAt = new Date(nowMs).toISOString()
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    let res: Response
    try {
      res = await doFetch(SOURCE_URL, { signal: ctrl.signal, headers: { 'user-agent': 'eaglewatch/pagasa' } })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) { const q = quietStatus(fetchedAt); memo = { at: nowMs, status: q }; return q }
    const raw = await res.text()
    const status = parsePagasa(raw, fetchedAt)
    memo = { at: nowMs, status }
    return status
  } catch (err) {
    console.error('[pagasa] fetch failed', err)
    const q = quietStatus(fetchedAt)
    memo = { at: nowMs, status: q } // cache the quiet result too, so we don't hammer a flaky source
    return q
  }
}
