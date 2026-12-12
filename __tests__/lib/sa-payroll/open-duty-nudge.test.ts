import { describe, expect, it } from 'vitest'
import { findNudgeTargets, nudgeCopy, NUDGE_LOOKBACK_DAYS } from '@/lib/sa-payroll/open-duty-nudge'

const NOW = '2026-07-02T16:00:00Z' // 2026-07-03 00:00 PHT

function so(over: Partial<{ id: string; sa_id: string; submitted_at: string; type: 'start' | 'end'; status: 'on_duty' | 'day_off'; shift: 'DS' | 'NS' | null }>) {
  return { id: 'r1', sa_id: 'sa-1', submitted_at: '2026-07-01T22:00:00Z', type: 'start' as const, status: 'on_duty' as const, shift: null, ...over }
}

describe('findNudgeTargets', () => {
  it('flags an unpaired start older than the threshold', () => {
    const targets = findNudgeTargets({
      soundoffs: [so({})], nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ saId: 'sa-1', soundoffId: 'r1', kind: 'unpaired_start' })
  })
  it('ignores an open start younger than the threshold', () => {
    const targets = findNudgeTargets({
      soundoffs: [so({ submitted_at: '2026-07-02T10:00:00Z' })], // 6h old
      nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(0)
  })
  it('ignores a paired start', () => {
    const targets = findNudgeTargets({
      soundoffs: [
        so({}),
        so({ id: 'r2', type: 'end', submitted_at: '2026-07-02T10:00:00Z' }),
      ],
      nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(0)
  })
  it('flags an orphan end older than the threshold', () => {
    const targets = findNudgeTargets({
      soundoffs: [so({ id: 'r9', type: 'end' })],
      nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ soundoffId: 'r9', kind: 'orphan_end' })
  })
  it('skips already-nudged duties (one nudge per duty per day)', () => {
    const targets = findNudgeTargets({
      soundoffs: [so({})], nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(['r1']),
    })
    expect(targets).toHaveLength(0)
  })
  it('ignores day-off rows entirely', () => {
    const targets = findNudgeTargets({
      soundoffs: [so({ status: 'day_off' })], nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(0)
  })
  it('handles multiple SAs independently', () => {
    const targets = findNudgeTargets({
      soundoffs: [
        so({}),
        so({ id: 'r2', sa_id: 'sa-2' }),
        so({ id: 'r3', sa_id: 'sa-2', type: 'end', submitted_at: '2026-07-02T08:00:00Z' }), // pairs r2
      ],
      nowIso: NOW, thresholdHours: 14, alreadyNudgedSoundoffIds: new Set(),
    })
    expect(targets).toHaveLength(1)
    expect(targets[0].saId).toBe('sa-1')
  })
})

describe('nudgeCopy', () => {
  it('renders PHT datetimes and branches on kind', () => {
    const start = nudgeCopy({ saId: 'sa-1', soundoffId: 'r1', kind: 'unpaired_start', at: '2026-07-01T22:00:00Z', workDate: '2026-07-02' })
    expect(start.title).toContain('Open duty')
    expect(start.body).toContain('End of Duty')
    const orphan = nudgeCopy({ saId: 'sa-1', soundoffId: 'r9', kind: 'orphan_end', at: '2026-07-01T22:00:00Z', workDate: '2026-07-02' })
    expect(orphan.title).toContain('without a Start')
  })
})

it('exports a sane lookback window', () => {
  expect(NUDGE_LOOKBACK_DAYS).toBeGreaterThanOrEqual(3)
})
