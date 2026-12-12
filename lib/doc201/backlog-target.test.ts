import { describe, it, expect } from 'vitest'
import {
  DOC201_BACKLOG_TARGET_KEYS, DOC201_BACKLOG_TARGET_MAX, DOC201_TARGET_COPY, DOC201_TARGET_KEYS,
  allDoc201TargetKeys, backlogTargetStatus, foldTargetAgainst, isMonthKey, parseTargetKind,
  parseTargetValue, resolveBacklogTarget, resolveDoc201Targets,
} from './backlog-target'

const rowsFor = (value: string | null, month: string | null) => [
  { key: DOC201_BACKLOG_TARGET_KEYS.value, value },
  { key: DOC201_BACKLOG_TARGET_KEYS.month, value: month },
]

describe('parseTargetValue', () => {
  it('accepts whole numbers inside the bounds, including 0', () => {
    expect(parseTargetValue('4000')).toBe(4000)
    expect(parseTargetValue(0)).toBe(0)
    expect(parseTargetValue(DOC201_BACKLOG_TARGET_MAX)).toBe(DOC201_BACKLOG_TARGET_MAX)
  })

  it('accepts a thousands-separated figure, which is how the owner reads it', () => {
    expect(parseTargetValue('4,000')).toBe(4000)
  })

  // Rejected, not clamped: this is the one setting whose whole point is that
  // the number is the owner's, so a silent clamp would store a target they
  // never chose.
  it('rejects out-of-range, fractional, negative and non-numeric input', () => {
    expect(parseTargetValue('-1')).toBeNull()
    expect(parseTargetValue('12.5')).toBeNull()
    expect(parseTargetValue(String(DOC201_BACKLOG_TARGET_MAX + 1))).toBeNull()
    expect(parseTargetValue('soon')).toBeNull()
    expect(parseTargetValue('')).toBeNull()
    expect(parseTargetValue(null)).toBeNull()
  })
})

describe('isMonthKey', () => {
  it('accepts YYYY-MM in a plausible calendar range', () => {
    expect(isMonthKey('2026-12')).toBe(true)
    expect(isMonthKey('2026-01')).toBe(true)
  })

  it('rejects malformed, out-of-range and full-date values', () => {
    expect(isMonthKey('2026-13')).toBe(false)
    expect(isMonthKey('2026-00')).toBe(false)
    expect(isMonthKey('1999-05')).toBe(false)
    expect(isMonthKey('2026-12-01')).toBe(false)
    expect(isMonthKey('')).toBe(false)
    expect(isMonthKey(null)).toBe(false)
  })
})

describe('resolveBacklogTarget', () => {
  it('resolves both rows into a target', () => {
    expect(resolveBacklogTarget(rowsFor('4000', '2026-12'))).toEqual({ kind: 'backlog' as const, value: 4000, month: '2026-12' })
  })

  // A half-set target is no target: the Target row has to say both "what" and
  // "by when" to mean anything.
  it('returns null when either row is absent or malformed', () => {
    expect(resolveBacklogTarget(rowsFor('4000', null))).toBeNull()
    expect(resolveBacklogTarget(rowsFor(null, '2026-12'))).toBeNull()
    expect(resolveBacklogTarget(rowsFor('4000', 'December'))).toBeNull()
    expect(resolveBacklogTarget(rowsFor('lots', '2026-12'))).toBeNull()
    expect(resolveBacklogTarget([])).toBeNull()
    expect(resolveBacklogTarget(null)).toBeNull()
  })
})

describe('backlogTargetStatus', () => {
  const months = ['2026-06', '2026-07', '2026-08']
  const totals = [5900, 6100, 6205]

  it('is tracking while the target month is still ahead and the gap is open', () => {
    const s = backlogTargetStatus({ kind: 'backlog' as const, value: 4000, month: '2026-12' }, months, totals)!
    expect(s.state).toBe('tracking')
    expect(s.gap).toBe(2205)
    expect(s.due).toBe(false)
    expect(s.latestMonth).toBe('2026-08')
  })

  it('is overdue once the latest month reaches the target month with a gap left', () => {
    const s = backlogTargetStatus({ kind: 'backlog' as const, value: 4000, month: '2026-08' }, months, totals)!
    expect(s.state).toBe('overdue')
    expect(s.due).toBe(true)
  })

  // A target that has been passed is met whether or not its month has come —
  // getting there early is not a different outcome.
  it('is met at or under target, with a negative gap', () => {
    const early = backlogTargetStatus({ kind: 'backlog' as const, value: 6500, month: '2026-12' }, months, totals)!
    expect(early.state).toBe('met')
    expect(early.gap).toBe(-295)
    const exact = backlogTargetStatus({ kind: 'backlog' as const, value: 6205, month: '2026-08' }, months, totals)!
    expect(exact.state).toBe('met')
    expect(exact.gap).toBe(0)
  })

  it('returns null without a target, without months, or on a length mismatch', () => {
    expect(backlogTargetStatus(null, months, totals)).toBeNull()
    expect(backlogTargetStatus({ kind: 'backlog' as const, value: 1, month: '2026-12' }, [], [])).toBeNull()
    expect(backlogTargetStatus({ kind: 'backlog' as const, value: 1, month: '2026-12' }, months, [1, 2])).toBeNull()
  })
})

describe('two-target keying (§3e item 1)', () => {
  const rows = [
    { key: DOC201_TARGET_KEYS.backlog.value, value: '4000' },
    { key: DOC201_TARGET_KEYS.backlog.month, value: '2026-12' },
    { key: DOC201_TARGET_KEYS.expiring.value, value: '300' },
    { key: DOC201_TARGET_KEYS.expiring.month, value: '2026-11' },
  ]

  it('keeps the two targets on distinct app_settings keys', () => {
    expect(DOC201_TARGET_KEYS.backlog.value).not.toBe(DOC201_TARGET_KEYS.expiring.value)
    expect(DOC201_TARGET_KEYS.backlog.month).not.toBe(DOC201_TARGET_KEYS.expiring.month)
    expect(allDoc201TargetKeys()).toHaveLength(4)
    expect(new Set(allDoc201TargetKeys()).size).toBe(4)
  })

  it('resolves both from one read, tagged with their kind', () => {
    const t = resolveDoc201Targets(rows)
    expect(t.backlog).toEqual({ kind: 'backlog', value: 4000, month: '2026-12' })
    expect(t.expiring).toEqual({ kind: 'expiring', value: 300, month: '2026-11' })
  })

  it('resolves one without the other — a half-configured pair is not an error', () => {
    const t = resolveDoc201Targets(rows.slice(0, 2))
    expect(t.backlog).not.toBeNull()
    expect(t.expiring).toBeNull()
  })

  it('narrows an untrusted kind before it can reach a key name', () => {
    expect(parseTargetKind('backlog')).toBe('backlog')
    expect(parseTargetKind('expiring')).toBe('expiring')
    expect(parseTargetKind('doc201.backlog_target.value')).toBeNull()
    expect(parseTargetKind('')).toBeNull()
    expect(parseTargetKind(null)).toBeNull()
    expect(parseTargetKind({ kind: 'backlog' })).toBeNull()
  })

  it('gives each kind its own copy so two chips never read alike', () => {
    expect(DOC201_TARGET_COPY.backlog.label).not.toBe(DOC201_TARGET_COPY.expiring.label)
    expect(DOC201_TARGET_COPY.expiring.blurb).toContain('LEADING')
  })
})

describe('foldTargetAgainst', () => {
  const target = { kind: 'expiring' as const, value: 300, month: '2026-11' }

  it('scores a today-snapshot the same way the series path scores a month-end', () => {
    expect(foldTargetAgainst(target, '2026-08', 450)).toMatchObject({ state: 'tracking', gap: 150 })
    expect(foldTargetAgainst(target, '2026-11', 450)).toMatchObject({ state: 'overdue', due: true })
    expect(foldTargetAgainst(target, '2026-08', 280)).toMatchObject({ state: 'met', gap: -20 })
    expect(foldTargetAgainst(null, '2026-08', 450)).toBeNull()
  })
})
