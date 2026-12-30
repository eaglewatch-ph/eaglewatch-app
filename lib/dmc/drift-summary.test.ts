// lib/dmc/drift-summary.test.ts
import { describe, it, expect } from 'vitest'
import { summarizeDriftForRow, decideDriftDigest, driftFingerprint, buildDriftAlertMessage } from './drift-summary'
import type { DriftReport } from './drift'

const NOW = '2026-08-28T20:20:00.000Z'

function report(over: Partial<DriftReport> = {}): DriftReport {
  return {
    inSync: true, changedGuardDays: 0, addedGuards: [], removedGuards: [],
    hasDrift: false, snapshotTotal: 100, currentTotal: 100, totalDelta: 0, shiftsCompared: true, rows: [],
    ...over,
  }
}

describe('summarizeDriftForRow', () => {
  it('writes in_sync with a timestamp when nothing differs', () => {
    const c = summarizeDriftForRow({ kind: 'checked', report: report() }, NOW)
    expect(c).toEqual({
      drift_state: 'in_sync', drift_total_delta: 0, drift_guard_days: 0,
      drift_added: 0, drift_removed: 0, drift_error: null, drift_checked_at: NOW,
    })
  })

  it('writes drifted with the signed delta', () => {
    const c = summarizeDriftForRow({ kind: 'checked', report: report({
      inSync: false, hasDrift: true, changedGuardDays: 3,
      snapshotTotal: 363.5, currentTotal: 373.5, totalDelta: 10,
    }) }, NOW)
    expect(c).toMatchObject({ drift_state: 'drifted', drift_total_delta: 10, drift_guard_days: 3 })
  })

  // The one-guard case: a guard's total was UNCHANGED while a shift moved
  // May 14 -> May 13. A totals-only badge would call this chart clean.
  it('reports drift when hours net to zero but a guard-day moved', () => {
    const c = summarizeDriftForRow({ kind: 'checked', report: report({
      inSync: false, hasDrift: true, changedGuardDays: 2, totalDelta: 0,
    }) }, NOW)
    expect(c).toMatchObject({ drift_state: 'drifted', drift_total_delta: 0, drift_guard_days: 2 })
  })

  it('counts added and removed guards', () => {
    const c = summarizeDriftForRow({ kind: 'checked', report: report({
      inSync: false, hasDrift: true, addedGuards: ['a', 'b'], removedGuards: ['c'],
    }) }, NOW)
    expect(c).toMatchObject({ drift_added: 2, drift_removed: 1 })
  })

  // A structural refusal is permanent — stamp it so the sweep moves on.
  it('stamps not_verifiable AND the timestamp for a structural refusal', () => {
    const c = summarizeDriftForRow({ kind: 'not_verifiable', reason: 'No snapshot' }, NOW)
    expect(c).toEqual({
      drift_state: 'not_verifiable', drift_total_delta: null, drift_guard_days: null,
      drift_added: null, drift_removed: null, drift_error: 'No snapshot', drift_checked_at: NOW,
    })
  })

  // A transient failure must NOT stamp the timestamp: the row keeps its last
  // good answer, and because drift_checked_at did not advance it re-sorts to
  // the front of the next run. Retry needs no separate mechanism.
  it('writes only the error for a transient failure — no state, no timestamp', () => {
    const c = summarizeDriftForRow({ kind: 'failed', reason: 'timeout' }, NOW)
    expect(c).toEqual({ drift_error: 'timeout' })
    expect(c).not.toHaveProperty('drift_checked_at')
    expect(c).not.toHaveProperty('drift_state')
  })
})

describe('decideDriftDigest', () => {
  it('fires on the first run when something is drifted', () => {
    const d = decideDriftDigest(['doc-1'], '')
    expect(d).toEqual({ fire: true, fingerprint: 'doc-1', newIds: ['doc-1'] })
  })

  it('stays silent when the drifted set is unchanged', () => {
    expect(decideDriftDigest(['doc-1'], 'doc-1').fire).toBe(false)
  })

  it('fires when the set gains a member', () => {
    const d = decideDriftDigest(['doc-1', 'doc-2'], 'doc-1')
    expect(d.fire).toBe(true)
    expect(d.newIds).toEqual(['doc-2'])
  })

  // Losing a member is good news, not an alert — but the cursor still advances
  // so that member re-alerts if it comes back.
  it('stays silent when the set only loses a member, advancing the cursor', () => {
    const d = decideDriftDigest(['doc-1'], 'doc-1,doc-2')
    expect(d.fire).toBe(false)
    expect(d.fingerprint).toBe('doc-1')
  })

  it('stays silent when nothing is drifted', () => {
    expect(decideDriftDigest([], 'doc-1').fire).toBe(false)
  })
})

// The first live run produced "1 ... Chart no longer match the timekeeping".
// The singular case is the COMMON one (production holds one DMC today), so the
// agreement bug would have been in front of the owner on day one.
describe('buildDriftAlertMessage', () => {
  it('agrees in the singular', () => {
    const { title, body } = buildDriftAlertMessage([{ label: 'McDo Camarin 1026', delta: 10 }])
    expect(title).toBe('Signed DMC no longer matches the DTR: 1 chart')
    expect(body).toContain('1 signed Detachment Manhour Chart no longer matches the timekeeping behind it')
    expect(body).toContain('McDo Camarin 1026 (+10.00 hrs)')
  })

  it('agrees in the plural', () => {
    const { title, body } = buildDriftAlertMessage([
      { label: 'A 1026', delta: 10 },
      { label: 'B 1026', delta: -4.5 },
    ])
    expect(title).toBe('Signed DMC no longer matches the DTR: 2 charts')
    expect(body).toContain('2 signed Detachment Manhour Charts no longer match the timekeeping behind them')
    expect(body).toContain('B 1026 (-4.50 hrs)')
  })

  it('names at most five charts and counts the rest', () => {
    const { body } = buildDriftAlertMessage(
      Array.from({ length: 7 }, (_, i) => ({ label: `D${i}`, delta: 1 })),
    )
    expect(body).toContain('+2 more')
    expect(body).not.toContain('D6 (')
  })
})

describe('driftFingerprint', () => {
  it('is order-independent and de-duplicated', () => {
    expect(driftFingerprint(['b', 'a', 'b'])).toBe('a,b')
  })
})
