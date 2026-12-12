import { describe, it, expect } from 'vitest'
import { buildCadenceRowPayload } from '@/lib/training/cadence-write'

const base = { curriculumId: 'cur1' }

describe('buildCadenceRowPayload', () => {
  it('builds a track-level interval row for a client target', () => {
    const r = buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'interval', value: 90, unit: 'days' })
    expect(r).toEqual({ ok: true, row: {
      curriculum_id: 'cur1', module_id: null, detachment_id: null, client_id: 'cl1',
      mode: 'interval', refresher_interval_value: 90, refresher_interval_unit: 'days',
    } })
  })

  it('builds a module-scoped interval row for a detachment target', () => {
    const r = buildCadenceRowPayload({ ...base, moduleId: 'm1', detachmentId: 'd1', mode: 'interval', value: 3, unit: 'months' })
    expect(r).toEqual({ ok: true, row: {
      curriculum_id: 'cur1', module_id: 'm1', detachment_id: 'd1', client_id: null,
      mode: 'interval', refresher_interval_value: 3, refresher_interval_unit: 'months',
    } })
  })

  it("builds a 'never' row with null value+unit (ignores any passed value)", () => {
    const r = buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'never', value: 99, unit: 'days' })
    expect(r).toEqual({ ok: true, row: {
      curriculum_id: 'cur1', module_id: null, detachment_id: null, client_id: 'cl1',
      mode: 'never', refresher_interval_value: null, refresher_interval_unit: null,
    } })
  })

  it('rejects zero targets', () => {
    expect(buildCadenceRowPayload({ ...base, mode: 'interval', value: 1, unit: 'days' }))
      .toEqual({ ok: false, error: 'Pick exactly one target — a detachment or a client.' })
  })

  it('rejects both targets', () => {
    expect(buildCadenceRowPayload({ ...base, detachmentId: 'd1', clientId: 'cl1', mode: 'interval', value: 1, unit: 'days' }))
      .toEqual({ ok: false, error: 'Pick exactly one target — a detachment or a client.' })
  })

  it('rejects interval with missing value or unit', () => {
    expect(buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'interval', value: null, unit: 'days' }).ok).toBe(false)
    expect(buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'interval', value: 5, unit: null }).ok).toBe(false)
  })

  it('rejects interval value < 1 or non-integer', () => {
    expect(buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'interval', value: 0, unit: 'days' }).ok).toBe(false)
    expect(buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'interval', value: 2.5, unit: 'days' }).ok).toBe(false)
  })

  it('rejects an invalid mode', () => {
    // @ts-expect-error testing runtime guard
    expect(buildCadenceRowPayload({ ...base, clientId: 'cl1', mode: 'sometimes' }).ok).toBe(false)
  })
})
