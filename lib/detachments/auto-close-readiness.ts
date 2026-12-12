// lib/detachments/auto-close-readiness.ts
//
// The deployment prerequisites of the nightly auto-close, as ONE decision shared by the runner (auto-close-run.ts, step 1b) and the
// Anomalies card (rules/ended-manhours-still-active.ts, R13-S1), so the card never promises "closes automatically tonight" while the
// runner would close nothing:
//   - body marker  detachment_auto_close_body_version() >= 3 (migration 20261122100100, auto-close PR 2b, replaced the function body; 2 was the
//                  20261111230000 body with the inline gate; R9-F1)
//   - writer guard the RPC answers `held / writer_guard_missing` for EVERY store while #1803's closed-store check is missing (R8-B1)
// The runner only learns the second one from the RPC itself, so the card asks the read-only twin of that gate,
// detachment_auto_close_writer_guard_ready() (migration 20261119110000; #1893): it only reads pg_proc, takes no lock and writes
// nothing, so a page render never enters the mutating close RPC (which takes the store_group_renumber advisory lock once the gate passes).
//
// Logs: constant messages plus allowlisted ids (hard rule h14).

import { MISSING_FUNCTION_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any

export const BODY_VERSION_RPC = 'detachment_auto_close_body_version'
export const MIN_BODY_VERSION = 3
/** The hold key the RPC answers for every store while the writer-side guard is missing. */
export const WRITER_GUARD_MISSING = 'writer_guard_missing'

export const WRITER_GUARD_READY_RPC = 'detachment_auto_close_writer_guard_ready'

/** `ok`: the function body is the upgraded one. `not_upgraded`: marker missing or older. `error`: could not tell. */
export async function checkBodyVersion(sb: Sb): Promise<'ok' | 'not_upgraded' | 'error'> {
  try {
    const { data, error } = await sb.rpc(BODY_VERSION_RPC)
    if (error) {
      if (hasCode(error, MISSING_FUNCTION_CODES)) {
        console.warn('[auto-close] function body not upgraded; skipping', { rpc: BODY_VERSION_RPC })
        return 'not_upgraded'
      }
      throw error
    }
    if (typeof data !== 'number' || !Number.isInteger(data) || data < MIN_BODY_VERSION) {
      console.warn('[auto-close] function body older than required; skipping', { rpc: BODY_VERSION_RPC })
      return 'not_upgraded'
    }
    return 'ok'
  } catch (error) {
    console.error('[auto-close] body version check failed', { rpc: BODY_VERSION_RPC, error })
    return 'error'
  }
}

/** Ask the read-only gate twin: `present` on true, `missing` on false; anything unclear (error, function not installed, a non-boolean) is `unknown`, never ready. A missing
 *  twin (PostgREST/Postgres "function does not exist") is logged as a constant 'gate function not installed' warning and is `unknown`, NOT `missing`: it says the migration is
 *  not applied, not that the writer guard is absent (issue #1911; mirrors checkBodyVersion). */
export async function probeWriterGuard(sb: Sb): Promise<'present' | 'missing' | 'unknown'> {
  try {
    const { data, error } = await sb.rpc(WRITER_GUARD_READY_RPC)
    if (error) {
      if (hasCode(error, MISSING_FUNCTION_CODES)) {
        console.warn('[auto-close] writer guard gate function not installed', { rpc: WRITER_GUARD_READY_RPC })
        return 'unknown'
      }
      throw error
    }
    if (data === true) return 'present'
    if (data === false) return 'missing'
    return 'unknown' // any other shape is not an answer
  } catch (error) {
    console.error('[auto-close] writer guard probe failed', { rpc: WRITER_GUARD_READY_RPC, error })
    return 'unknown'
  }
}

export type AutoCloseReadiness =
  | { ok: true }
  | { ok: false; reason: 'not_upgraded' | 'writer_guard_missing' | 'unverified' }

/** Same order as the runner: body marker first, then the writer guard. An unreadable check is `unverified` (never ready). */
export async function checkAutoCloseReadiness(sb: Sb): Promise<AutoCloseReadiness> {
  const body = await checkBodyVersion(sb)
  if (body === 'not_upgraded') return { ok: false, reason: 'not_upgraded' }
  if (body === 'error') return { ok: false, reason: 'unverified' }
  const guard = await probeWriterGuard(sb)
  if (guard === 'missing') return { ok: false, reason: 'writer_guard_missing' }
  if (guard === 'unknown') return { ok: false, reason: 'unverified' }
  return { ok: true }
}
