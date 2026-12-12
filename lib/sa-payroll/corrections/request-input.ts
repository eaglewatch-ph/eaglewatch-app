// lib/sa-payroll/corrections/request-input.ts
// CLIENT-SAFE. Turns the raw request form (Manila date + time as typed, free-text reason) into the values the action stores.
// Pure: no I/O, no clock. Never throws on a hostile input; every refusal is a fixed string (the input is never echoed).

import { phtLocalToIso } from '@/lib/datetime/pht'
import { REQUEST_INPUT_ERRORS as E } from './request-messages'
import { REASON_MAX } from './rules'
import { CORRECTION_KINDS, type CorrectionKind } from './types'

export type ParsedRequest =
  | { ok: true; kind: CorrectionKind; proposedAt: string | null; reason: string }
  | { ok: false; error: string }

const TIME_KINDS: readonly CorrectionKind[] = ['correct_time', 'add_end', 'add_start']
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/

export function parseRequestInput(raw: { kind: unknown; proposedLocal: unknown; reason: unknown }): ParsedRequest {
  const kindIn = raw?.kind
  const kind = CORRECTION_KINDS.find((k) => k === kindIn)
  if (!kind) return { ok: false, error: E.badKind }

  if (typeof raw.reason !== 'string') return { ok: false, error: E.reasonRequired }
  const reason = raw.reason.trim()
  if (!reason) return { ok: false, error: E.reasonRequired }
  if (reason.length > REASON_MAX) return { ok: false, error: E.reasonTooLong }

  const local = raw.proposedLocal
  if (!TIME_KINDS.includes(kind)) {
    if (local !== null && local !== undefined) return { ok: false, error: E.timeNotAllowed }
    return { ok: true, kind, proposedAt: null, reason }
  }
  if (local === null || local === undefined || local === '') return { ok: false, error: E.timeRequired }
  if (typeof local !== 'string' || !LOCAL_RE.test(local)) return { ok: false, error: E.timeInvalid }
  const proposedAt = phtLocalToIso(local)
  if (!proposedAt) return { ok: false, error: E.timeInvalid }
  return { ok: true, kind, proposedAt, reason }
}
