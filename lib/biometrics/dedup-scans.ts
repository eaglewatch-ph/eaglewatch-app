// lib/biometrics/dedup-scans.ts
//
// Cluster scans within BIOMETRIC_DEDUP_WINDOW_SECONDS per guard. CrossChex
// fingerprint readers commonly emit 5–15 scans for one finger-touch; the
// 60s window matches the brainstorm's empirical Inoza Feb 2026 sample
// (14 IN scans in 36s).

import {
  BIOMETRIC_DEDUP_WINDOW_SECONDS,
  type RawScan,
  type ScanCluster,
} from './types'

export function clusterScans(scans: RawScan[]): ScanCluster[] {
  if (scans.length === 0) return []

  // Group by guard, then cluster within each group.
  const byGuard = new Map<string, RawScan[]>()
  for (const s of scans) {
    const arr = byGuard.get(s.guardCode) ?? []
    arr.push(s)
    byGuard.set(s.guardCode, arr)
  }

  const windowMs = BIOMETRIC_DEDUP_WINDOW_SECONDS * 1000
  const out: ScanCluster[] = []

  for (const [guardCode, guardScans] of byGuard) {
    const sorted = [...guardScans].sort((a, b) => a.scannedAt.getTime() - b.scannedAt.getTime())
    let current: RawScan[] = []
    for (const s of sorted) {
      if (current.length === 0) {
        current.push(s)
        continue
      }
      const lastMs = current[current.length - 1].scannedAt.getTime()
      if (s.scannedAt.getTime() - lastMs <= windowMs) {
        current.push(s)
      } else {
        out.push(mkCluster(guardCode, current))
        current = [s]
      }
    }
    if (current.length > 0) out.push(mkCluster(guardCode, current))
  }

  return out
}

function mkCluster(guardCode: string, scans: RawScan[]): ScanCluster {
  return {
    guardCode,
    startAt: scans[0].scannedAt,
    endAt: scans[scans.length - 1].scannedAt,
    scans,
  }
}
