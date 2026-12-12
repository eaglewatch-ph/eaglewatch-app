import { describe, it, expect } from 'vitest'
import { buildTrainingNudgeContent, buildTrainingBulkNudgeContent } from './nudge-content'

describe('buildTrainingNudgeContent', () => {
  it('defaults to the onboarding "guard_stuck" notification', () => {
    const c = buildTrainingNudgeContent('onboarding', 'Juan Dela Cruz')
    expect(c.type).toBe('training.guard_stuck')
    expect(c.title).toMatch(/onboarding/i)
    expect(c.body).toContain('Juan Dela Cruz')
    expect(c.body).toMatch(/onboarding/i)
  })

  it('uses the refresher_due kind + re-certification copy for refreshers', () => {
    const c = buildTrainingNudgeContent('refresher', 'Maria Santos')
    expect(c.type).toBe('training.refresher_due')
    expect(c.title).toMatch(/refresher|re-?certif/i)
    expect(c.body).toContain('Maria Santos')
    expect(c.body).toMatch(/re-?certif|refresher/i)
    expect(c.body).not.toMatch(/onboarding/i)
  })
})

describe('buildTrainingBulkNudgeContent', () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `Guard ${i + 1}`)

  it('names the module so the supervisor knows what to chase', () => {
    const c = buildTrainingBulkNudgeContent('onboarding', {
      fullNames: ['Juan Dela Cruz', 'Maria Santos'],
      moduleTitle: 'Code of Discipline',
    })
    expect(c.type).toBe('training.guard_stuck')
    expect(c.title).toContain('2 guards')
    expect(c.body).toContain('Code of Discipline')
    expect(c.body).toContain('Juan Dela Cruz')
    expect(c.body).toContain('Maria Santos')
  })

  it('falls back to generic copy when no module filter was active', () => {
    const c = buildTrainingBulkNudgeContent('onboarding', { fullNames: ['Juan Dela Cruz'], moduleTitle: null })
    expect(c.body).toMatch(/required onboarding training/i)
    expect(c.body).not.toContain('“')
  })

  it('reads grammatically for a single guard', () => {
    const c = buildTrainingBulkNudgeContent('onboarding', { fullNames: ['Solo Guard'], moduleTitle: 'Use of Force' })
    expect(c.title).toBe('1 guard stuck in onboarding training')
    expect(c.body).toContain('1 guard has not completed')
  })

  it('truncates a long roster to "+N more" so the bell stays readable', () => {
    const c = buildTrainingBulkNudgeContent('onboarding', { fullNames: names(12), moduleTitle: 'M' })
    expect(c.title).toContain('12 guards')
    expect(c.body).toContain('Guard 8')
    expect(c.body).not.toContain('Guard 9')
    expect(c.body).toContain('+4 more')
  })

  it('does not add "+N more" when the roster fits exactly', () => {
    const c = buildTrainingBulkNudgeContent('onboarding', { fullNames: names(8), moduleTitle: 'M' })
    expect(c.body).toContain('Guard 8')
    expect(c.body).not.toMatch(/more/)
  })

  it('uses the refresher kind + copy for refreshers', () => {
    const c = buildTrainingBulkNudgeContent('refresher', { fullNames: names(3), moduleTitle: 'First Aid' })
    expect(c.type).toBe('training.refresher_due')
    expect(c.body).toMatch(/re-?certify/i)
    expect(c.body).not.toMatch(/onboarding/i)
  })
})
