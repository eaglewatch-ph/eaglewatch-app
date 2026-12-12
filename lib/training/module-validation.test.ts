import { describe, it, expect } from 'vitest'
import { validateModuleForPublish, type PublishInput } from './module-validation'

const base: PublishInput = {
  lessonCount: 2, hasExam: true, questionCount: 12, drawCount: 10,
  passPct: 80, isRequired: true, hasRequiredAck: false,
}

describe('validateModuleForPublish', () => {
  it('passes a well-formed module', () => {
    expect(validateModuleForPublish(base)).toEqual({ ok: true, reasons: [] })
  })

  it('fails with no lessons', () => {
    const r = validateModuleForPublish({ ...base, lessonCount: 0 })
    expect(r.ok).toBe(false)
    expect(r.reasons.some((m) => /at least one lesson/i.test(m))).toBe(true)
  })

  it('fails when the bank is smaller than the draw count', () => {
    const r = validateModuleForPublish({ ...base, questionCount: 8, drawCount: 10 })
    expect(r.ok).toBe(false)
    expect(r.reasons.some((m) => /at least 10 questions/i.test(m))).toBe(true)
  })

  it('fails on an out-of-range pass percentage', () => {
    expect(validateModuleForPublish({ ...base, passPct: 0 }).ok).toBe(false)
    expect(validateModuleForPublish({ ...base, passPct: 101 }).ok).toBe(false)
  })

  it('fails a required module that gates on nothing', () => {
    const r = validateModuleForPublish({ ...base, hasExam: false, hasRequiredAck: false })
    expect(r.ok).toBe(false)
    expect(r.reasons.some((m) => /exam or a required acknowledgement/i.test(m))).toBe(true)
  })

  it('passes a required acknowledgement-only module', () => {
    expect(validateModuleForPublish({
      lessonCount: 1, hasExam: false, questionCount: 0, drawCount: 10,
      passPct: 80, isRequired: true, hasRequiredAck: true,
    })).toEqual({ ok: true, reasons: [] })
  })

  it('allows an optional module with no gating element', () => {
    expect(validateModuleForPublish({
      lessonCount: 1, hasExam: false, questionCount: 0, drawCount: 10,
      passPct: 80, isRequired: false, hasRequiredAck: false,
    }).ok).toBe(true)
  })
})
