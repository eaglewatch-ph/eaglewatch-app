import { describe, it, expect } from 'vitest'
import { moduleCadenceNotes, describeCadence, type CadenceTargetLike } from './cadence-summary'

const M = 'mod-1'
const OTHER = 'mod-2'

const client = (over: Partial<CadenceTargetLike> = {}): CadenceTargetLike => ({
  id: 'c1', name: 'McDonalds', cadence: null, moduleOverrides: [], ...over,
})

describe('moduleCadenceNotes', () => {
  it('returns nothing when there is no assignment view', () => {
    expect(moduleCadenceNotes(null, M)).toEqual([])
  })

  it('returns nothing when a target has no override (module default applies)', () => {
    expect(moduleCadenceNotes({ detachments: [], clients: [client()] }, M)).toEqual([])
  })

  it('reports a track-level cadence for every module in the track', () => {
    const view = { detachments: [], clients: [client({ cadence: { mode: 'interval', value: 4, unit: 'months' } })] }
    const notes = moduleCadenceNotes(view, M)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ targetName: 'McDonalds', kind: 'client', scope: 'track', value: 4, unit: 'months' })
  })

  it('prefers a per-module override over that target’s track cadence', () => {
    const view = {
      detachments: [],
      clients: [client({
        cadence: { mode: 'interval', value: 4, unit: 'months' },
        moduleOverrides: [{ moduleId: M, mode: 'interval', value: 9, unit: 'months' }],
      })],
    }
    expect(moduleCadenceNotes(view, M)[0]).toMatchObject({ scope: 'module', value: 9 })
  })

  it('ignores a per-module override aimed at a different module', () => {
    const view = {
      detachments: [],
      clients: [client({
        cadence: { mode: 'interval', value: 4, unit: 'months' },
        moduleOverrides: [{ moduleId: OTHER, mode: 'interval', value: 9, unit: 'months' }],
      })],
    }
    expect(moduleCadenceNotes(view, M)[0]).toMatchObject({ scope: 'track', value: 4 })
  })

  it('normalises "never" to null value/unit', () => {
    const view = { detachments: [], clients: [client({ cadence: { mode: 'never', value: 3, unit: 'months' } })] }
    expect(moduleCadenceNotes(view, M)[0]).toMatchObject({ mode: 'never', value: null, unit: null })
  })

  it('lists detachments before clients (most-specific target first)', () => {
    const view = {
      detachments: [{ id: 'd1', name: 'Mcdo Congressional', cadence: { mode: 'interval' as const, value: 2, unit: 'months' as const }, moduleOverrides: [] }],
      clients: [client({ cadence: { mode: 'interval', value: 4, unit: 'months' } })],
    }
    expect(moduleCadenceNotes(view, M).map((n) => n.kind)).toEqual(['detachment', 'client'])
  })
})

describe('describeCadence', () => {
  it('renders intervals and never', () => {
    expect(describeCadence({ mode: 'interval', value: 4, unit: 'months' })).toBe('every 4 months')
    expect(describeCadence({ mode: 'never', value: null, unit: null })).toBe('never re-certify')
    expect(describeCadence({ mode: 'interval', value: null, unit: null })).toBe('inherits module default')
  })
})
