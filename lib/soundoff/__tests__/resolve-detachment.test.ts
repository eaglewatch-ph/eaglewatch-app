import { describe, it, expect } from 'vitest'
import { decideSoundoffDetachment } from '../resolve-detachment'

const D = 'det-active-uuid'

describe('decideSoundoffDetachment', () => {
  it('start, active picked → ok with that detachment', () => {
    expect(decideSoundoffDetachment({ type: 'start', candidateDetachmentId: D, candidateIsTerminated: false }))
      .toEqual({ kind: 'ok', detachmentId: D })
  })

  it('end, active picked → ok with that detachment', () => {
    expect(decideSoundoffDetachment({ type: 'end', candidateDetachmentId: D, candidateIsTerminated: false }))
      .toEqual({ kind: 'ok', detachmentId: D })
  })

  it('start, no detachment → missing', () => {
    expect(decideSoundoffDetachment({ type: 'start', candidateDetachmentId: null, candidateIsTerminated: false }))
      .toEqual({ kind: 'missing' })
  })

  it('start, terminated → block', () => {
    expect(decideSoundoffDetachment({ type: 'start', candidateDetachmentId: D, candidateIsTerminated: true }))
      .toEqual({ kind: 'block' })
  })

  it('end, terminated → block', () => {
    expect(decideSoundoffDetachment({ type: 'end', candidateDetachmentId: D, candidateIsTerminated: true }))
      .toEqual({ kind: 'block' })
  })

  it('day_off, active picked → ok with that detachment', () => {
    expect(decideSoundoffDetachment({ type: 'day_off', candidateDetachmentId: D, candidateIsTerminated: false }))
      .toEqual({ kind: 'ok', detachmentId: D })
  })

  it('day_off, terminated → ok with NULL (drop attribution, never block)', () => {
    expect(decideSoundoffDetachment({ type: 'day_off', candidateDetachmentId: D, candidateIsTerminated: true }))
      .toEqual({ kind: 'ok', detachmentId: null })
  })

  it('day_off, no detachment → ok with NULL (day-off needs no detachment)', () => {
    expect(decideSoundoffDetachment({ type: 'day_off', candidateDetachmentId: null, candidateIsTerminated: false }))
      .toEqual({ kind: 'ok', detachmentId: null })
  })
})
