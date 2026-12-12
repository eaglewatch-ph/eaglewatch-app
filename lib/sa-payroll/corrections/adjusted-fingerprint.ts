// lib/sa-payroll/corrections/adjusted-fingerprint.ts  (SERVER-ONLY: node:crypto)
//
// The approval token for an ADJUSTED time. soundoffFingerprint (./fingerprint) hashes the SA's ROWS in the affected windows, not the proposed
// instant, so two different reviewer times inside the same pay window have the SAME row hash. The preview of an edited time therefore hands the
// reviewer sha256(rowHash | adj | epochMs) and approve compares that token; the RPC still receives the plain row hash it recomputes itself.
// SCOPE: this is a STALE-UI guard, not a cryptographic binding. The token hashes only public inputs, so a hand-crafted request could mint it,
// exactly as it can mint today's plain fingerprint. That is acceptable: only admin-tier reviewers reach the approve action, and the real integrity
// guards are the server-side re-preview of the effective time plus the RPC's own fingerprint / shape / clash / settled checks.
// An UNCHANGED time uses the plain hash (nothing about the SA's own time is bound: it is fixed by the stored row).
import 'server-only'
import { createHash } from 'node:crypto'

export function bindFingerprintToTime(fingerprint: string, adjustedAtIso: string): string {
  return createHash('sha256').update(`${fingerprint}|adj|${Math.floor(Date.parse(adjustedAtIso))}`, 'utf8').digest('hex')
}

/** What the reviewer's client holds and echoes back: the plain hash, or the time-bound token when the reviewer edited the time. */
export function approvalFingerprint(fingerprint: string, adjustedAtIso: string | null): string {
  return adjustedAtIso === null ? fingerprint : bindFingerprintToTime(fingerprint, adjustedAtIso)
}
