import { describe, it, expect } from 'vitest'
import {
  buildMarkReturnedPayload,
  partitionMarkReturnTargets,
  summarizeMarkReturned,
  type MarkReturnTarget,
} from './mark-returned'

const TARGET_WITH_DET: MarkReturnTarget = {
  guardId: 'guard-1',
  guardName: 'Juan dela Cruz',
  guardCode: 'G001',
  detachmentId: 'det-1',
  detachmentName: 'Alpha Post',
}

const TARGET_NO_DET: MarkReturnTarget = {
  guardId: 'guard-2',
  guardName: 'Maria Santos',
  guardCode: 'G002',
  detachmentId: '',        // no detachment on record → skipped
  detachmentName: '—',
}

// ── buildMarkReturnedPayload ────────────────────────────────────────────────

describe('buildMarkReturnedPayload', () => {
  it('returns movementType assignment_order', () => {
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, '2026-06-14')
    expect(p.movementType).toBe('assignment_order')
  })

  it('passes guardId through unchanged', () => {
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, '2026-06-14')
    expect(p.guardId).toBe('guard-1')
  })

  it('passes detachmentId through unchanged', () => {
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, '2026-06-14')
    expect(p.detachmentId).toBe('det-1')
  })

  it('uses the today string as effectiveDate', () => {
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, '2026-06-14')
    expect(p.effectiveDate).toBe('2026-06-14')
  })

  it('passes today through exactly (no mutation)', () => {
    const today = '2026-07-01'
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, today)
    expect(p.effectiveDate).toBe(today)
  })

  it('produces the exact four-key shape expected by the action', () => {
    const p = buildMarkReturnedPayload(TARGET_WITH_DET, '2026-06-14')
    const keys = Object.keys(p).sort()
    expect(keys).toEqual(['detachmentId', 'effectiveDate', 'guardId', 'movementType'].sort())
  })
})

// ── partitionMarkReturnTargets ──────────────────────────────────────────────

describe('partitionMarkReturnTargets', () => {
  it('puts a target with a detachmentId into fileable', () => {
    const { fileable, skipped } = partitionMarkReturnTargets([TARGET_WITH_DET])
    expect(fileable).toHaveLength(1)
    expect(skipped).toHaveLength(0)
    expect(fileable[0].guardId).toBe('guard-1')
  })

  it('puts a target with an empty detachmentId into skipped', () => {
    const { fileable, skipped } = partitionMarkReturnTargets([TARGET_NO_DET])
    expect(fileable).toHaveLength(0)
    expect(skipped).toHaveLength(1)
    expect(skipped[0].guardId).toBe('guard-2')
  })

  it('correctly partitions a mixed list', () => {
    const { fileable, skipped } = partitionMarkReturnTargets([
      TARGET_WITH_DET,
      TARGET_NO_DET,
    ])
    expect(fileable).toHaveLength(1)
    expect(skipped).toHaveLength(1)
  })

  it('returns empty arrays for an empty input', () => {
    const { fileable, skipped } = partitionMarkReturnTargets([])
    expect(fileable).toHaveLength(0)
    expect(skipped).toHaveLength(0)
  })

  it('puts multiple fileable targets all into fileable', () => {
    const t2: MarkReturnTarget = { ...TARGET_WITH_DET, guardId: 'guard-3', detachmentId: 'det-2' }
    const { fileable, skipped } = partitionMarkReturnTargets([TARGET_WITH_DET, t2])
    expect(fileable).toHaveLength(2)
    expect(skipped).toHaveLength(0)
  })
})

// ── summarizeMarkReturned ───────────────────────────────────────────────────

describe('summarizeMarkReturned', () => {
  it('counts all successes when every result is ok', () => {
    const results = [
      { guardId: 'guard-1', ok: true },
      { guardId: 'guard-2', ok: true },
    ]
    const { succeeded, failed, firstError } = summarizeMarkReturned(results)
    expect(succeeded).toBe(2)
    expect(failed).toBe(0)
    expect(firstError).toBeNull()
  })

  it('counts all failures when every result is !ok', () => {
    const results = [
      { guardId: 'guard-1', ok: false, error: 'Rate limit' },
      { guardId: 'guard-2', ok: false, error: 'Blocking tag' },
    ]
    const { succeeded, failed, firstError } = summarizeMarkReturned(results)
    expect(succeeded).toBe(0)
    expect(failed).toBe(2)
    expect(firstError).toBe('Rate limit')  // first error wins
  })

  it('returns the first error from a mixed success/failure list', () => {
    const results = [
      { guardId: 'guard-1', ok: true },
      { guardId: 'guard-2', ok: false, error: 'Blocking tag' },
      { guardId: 'guard-3', ok: false, error: 'Later error' },
    ]
    const { succeeded, failed, firstError } = summarizeMarkReturned(results)
    expect(succeeded).toBe(1)
    expect(failed).toBe(2)
    expect(firstError).toBe('Blocking tag')
  })

  it('falls back firstError to "Unknown error" when ok:false has no error string', () => {
    const results = [{ guardId: 'guard-1', ok: false }]
    const { firstError } = summarizeMarkReturned(results)
    expect(firstError).toBe('Unknown error')
  })

  it('returns zero counts and null firstError for an empty result array', () => {
    const { succeeded, failed, firstError } = summarizeMarkReturned([])
    expect(succeeded).toBe(0)
    expect(failed).toBe(0)
    expect(firstError).toBeNull()
  })
})
