// lib/movements/ao-training-gap-digest.test.ts
//
// Pure builder tests. Covers: empty → null, grouping by detachment, the
// AO_GAP_CAP + "…and N more" overflow tail, and singular/plural in the title.
import { describe, it, expect } from 'vitest'
import { buildAoTrainingGapDigest, type AoGapLine } from './ao-training-gap-digest'
import type { TrainingWarningSnapshot } from './training-warning'

function warning(over: Partial<TrainingWarningSnapshot> = {}): TrainingWarningSnapshot {
  return {
    reason: 'overdue',
    curriculum_id: 'c1',
    curriculum_name: 'Foot Locker',
    worst_due_at: '2026-08-15T00:00:00Z',
    grace_ends_at: '2026-08-29T00:00:00Z',
    past_grace: true,
    mode: 'soft',
    checked_at: '2026-09-01T00:00:00Z',
    ...over,
  }
}

function line(over: Partial<AoGapLine> = {}): AoGapLine {
  return {
    guardName: 'Juan Dela Cruz',
    guardCode: 'G-001',
    detachmentName: 'Foot Locker Ortigas',
    effectiveDate: '2026-08-04',
    warning: warning(),
    ...over,
  }
}

describe('buildAoTrainingGapDigest', () => {
  it('returns null for an empty list — a quiet week is not a failure', () => {
    expect(buildAoTrainingGapDigest([])).toBeNull()
  })

  it('singular title for exactly one AO', () => {
    const out = buildAoTrainingGapDigest([line()])
    expect(out).not.toBeNull()
    expect(out!.title).toBe('1 Assignment Order filed over a training gap this week')
  })

  it('plural title for more than one AO', () => {
    const out = buildAoTrainingGapDigest([line(), line({ guardName: 'Maria Santos', guardCode: 'G-002' })])
    expect(out!.title).toBe('2 Assignment Orders filed over a training gap this week')
  })

  it('groups lines under "— Detachment —" headers using trainingWarningSummary for the gap detail', () => {
    const out = buildAoTrainingGapDigest([
      line({ detachmentName: 'Site A', guardName: 'Guard One', guardCode: 'G-100' }),
      line({ detachmentName: 'Site B', guardName: 'Guard Two', guardCode: 'G-200' }),
      line({ detachmentName: 'Site A', guardName: 'Guard Three', guardCode: 'G-300' }),
    ])
    expect(out!.body).toBe(
      [
        '— Site A —',
        'Guard One (G-100) — Foot Locker — refresher overdue · due Aug 15, 2026 · past grace — eff. Aug 4, 2026',
        'Guard Three (G-300) — Foot Locker — refresher overdue · due Aug 15, 2026 · past grace — eff. Aug 4, 2026',
        '— Site B —',
        'Guard Two (G-200) — Foot Locker — refresher overdue · due Aug 15, 2026 · past grace — eff. Aug 4, 2026',
      ].join('\n'),
    )
  })

  it('omits the guard code and eff. date segments when absent', () => {
    const out = buildAoTrainingGapDigest([
      line({ guardCode: null, effectiveDate: null, detachmentName: 'Site A', guardName: 'Guard One' }),
    ])
    expect(out!.body).toBe(
      '— Site A —\nGuard One — Foot Locker — refresher overdue · due Aug 15, 2026 · past grace',
    )
  })

  it('falls back to "Unassigned" when detachmentName is empty', () => {
    const out = buildAoTrainingGapDigest([line({ detachmentName: '' })])
    expect(out!.body.startsWith('— Unassigned —')).toBe(true)
  })

  it('caps at AO_GAP_CAP Assignment Orders and appends a "…and N more" tail, cutting mid-group', () => {
    const groupA = Array.from({ length: 60 }, (_, i) =>
      line({ detachmentName: 'Site A', guardName: `A Guard ${i}`, guardCode: `A-${i}` }),
    )
    const groupB = Array.from({ length: 45 }, (_, i) =>
      line({ detachmentName: 'Site B', guardName: `B Guard ${i}`, guardCode: `B-${i}` }),
    )
    const out = buildAoTrainingGapDigest([...groupA, ...groupB])!
    const lines = out.body.split('\n')

    // Both group headers present.
    expect(lines).toContain('— Site A —')
    expect(lines).toContain('— Site B —')
    // Site A's 60 AOs all fit; Site B is truncated to the remaining 40 (cap 100).
    expect(lines.filter((l) => l.startsWith('A Guard'))).toHaveLength(60)
    expect(lines.filter((l) => l.startsWith('B Guard'))).toHaveLength(40)
    // 5 of Site B's 45 didn't fit.
    expect(out.body.endsWith('…and 5 more')).toBe(true)
    // Title still counts the true total, not just what's shown.
    expect(out.title).toBe('105 Assignment Orders filed over a training gap this week')
  })

  it('does not truncate when the total is exactly at the cap', () => {
    const lines = Array.from({ length: 100 }, (_, i) => line({ guardName: `Guard ${i}`, guardCode: `G-${i}` }))
    const out = buildAoTrainingGapDigest(lines)!
    expect(out.body.includes('…and')).toBe(false)
    expect(out.body.split('\n')).toHaveLength(101) // 1 header + 100 lines
  })
})
