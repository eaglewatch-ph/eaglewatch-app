// lib/movements/training-warning.test.ts
//
// The display strings are pure concatenation — a typo or a dropped separator
// produces no type error and no test failure anywhere else. These lock the
// wording and the branch behaviour (curriculum fallback, overdue vs incomplete,
// due-date present/absent, past vs within grace).
import { describe, it, expect } from 'vitest'
import {
  trainingWarningTooltip,
  trainingWarningSummary,
  liveTrainingWarningTooltip,
  type TrainingWarningSnapshot,
} from './training-warning'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'

function snap(over: Partial<TrainingWarningSnapshot> = {}): TrainingWarningSnapshot {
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

describe('trainingWarningTooltip', () => {
  it('overdue, past grace, with a due date', () => {
    expect(trainingWarningTooltip(snap())).toBe(
      'Training gap at filing: Foot Locker refresher overdue (due Aug 15, 2026), past grace',
    )
  })
  it('incomplete and within grace drops the grace suffix', () => {
    expect(trainingWarningTooltip(snap({ reason: 'incomplete', past_grace: false }))).toBe(
      'Training gap at filing: Foot Locker incomplete (due Aug 15, 2026)',
    )
  })
  it('no due date drops the parenthetical', () => {
    expect(trainingWarningTooltip(snap({ worst_due_at: null, past_grace: false }))).toBe(
      'Training gap at filing: Foot Locker refresher overdue',
    )
  })
  it('falls back when the curriculum name is missing', () => {
    expect(trainingWarningTooltip(snap({ curriculum_name: null, worst_due_at: null }))).toBe(
      'Training gap at filing: enforced curriculum refresher overdue, past grace',
    )
  })
  it('tolerates an empty snapshot (older rows / partial jsonb)', () => {
    expect(trainingWarningTooltip({})).toBe('Training gap at filing: enforced curriculum incomplete')
  })
})

describe('trainingWarningSummary', () => {
  it('overdue, past grace, with a due date', () => {
    expect(trainingWarningSummary(snap())).toBe(
      'Foot Locker — refresher overdue · due Aug 15, 2026 · past grace',
    )
  })
  it('within grace says so explicitly', () => {
    expect(trainingWarningSummary(snap({ reason: 'incomplete', past_grace: false }))).toBe(
      'Foot Locker — incomplete · due Aug 15, 2026 · within grace',
    )
  })
  it('no due date drops that segment but keeps the grace verdict', () => {
    expect(trainingWarningSummary(snap({ worst_due_at: null }))).toBe(
      'Foot Locker — refresher overdue · past grace',
    )
  })
  it('falls back when the curriculum name is missing', () => {
    expect(trainingWarningSummary(snap({ curriculum_name: null, worst_due_at: null, past_grace: false }))).toBe(
      'Enforced curriculum — refresher overdue · within grace',
    )
  })
})

describe('liveTrainingWarningTooltip', () => {
  const live: AssignmentTrainingWarning = {
    reason: 'overdue',
    severity: 'past_grace',
    curriculumId: 'c1',
    curriculumName: 'Foot Locker',
    worstDueAt: '2026-08-15T00:00:00Z',
    graceEndsAt: '2026-08-29T00:00:00Z',
    mode: 'soft',
  }

  it('carries the same detail as the stored-snapshot tooltip, without "at filing"', () => {
    expect(liveTrainingWarningTooltip(live)).toBe(
      'Training gap: Foot Locker refresher overdue (due Aug 15, 2026), past grace',
    )
    // Same phrase after the prefix — the two surfaces must not drift apart.
    expect(liveTrainingWarningTooltip(live).replace('Training gap: ', '')).toBe(
      trainingWarningTooltip(snap()).replace('Training gap at filing: ', ''),
    )
  })
  it('maps severity in_grace to no grace suffix', () => {
    expect(liveTrainingWarningTooltip({ ...live, severity: 'in_grace', reason: 'incomplete' })).toBe(
      'Training gap: Foot Locker incomplete (due Aug 15, 2026)',
    )
  })
  it('falls back when the curriculum name is null', () => {
    expect(liveTrainingWarningTooltip({ ...live, curriculumName: null, worstDueAt: null })).toBe(
      'Training gap: Enforced training refresher overdue, past grace',
    )
  })
})
