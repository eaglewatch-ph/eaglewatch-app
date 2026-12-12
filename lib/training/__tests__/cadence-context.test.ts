import { describe, it, expect, vi } from 'vitest'
import { buildCadenceContext, hasCadenceOverrides, loadCadenceContext, loadCadenceContextOrDefaults } from '@/lib/training/cadence-context'

const MOD = { value: 12, unit: 'months' as const }
const NONE = { value: null, unit: null }

// guard g1 -> det d1 -> client c1 ; guard g2 -> det d2 -> client c1 ; guard g3 -> no detachment
const detByEmp = new Map<string, string | null>([['g1', 'd1'], ['g2', 'd2'], ['g3', null]])
const clientByDet = new Map<string, string | null>([['d1', 'c1'], ['d2', 'c1']])

describe('buildCadenceContext.cadenceFor', () => {
  it('module default when no override matches', () => {
    const ctx = buildCadenceContext([], detByEmp, clientByDet)
    expect(ctx.cadenceFor('g1', 'cur1', 'm1', MOD)).toEqual({ value: 12, unit: 'months', source: 'module' })
  })
  it('client track-level override reaches a guard via their detachment client', () => {
    const ctx = buildCadenceContext(
      [{ curriculum_id: 'cur1', module_id: null, detachment_id: null, client_id: 'c1', mode: 'interval', refresher_interval_value: 90, refresher_interval_unit: 'days' }],
      detByEmp, clientByDet,
    )
    expect(ctx.cadenceFor('g1', 'cur1', 'm1', NONE)).toEqual({ value: 90, unit: 'days', source: 'client' })
    expect(ctx.cadenceFor('g2', 'cur1', 'm1', NONE)).toEqual({ value: 90, unit: 'days', source: 'client' })
  })
  it('detachment override only reaches that detachment; module-specific only that module', () => {
    const ctx = buildCadenceContext(
      [
        { curriculum_id: 'cur1', module_id: 'm1', detachment_id: 'd1', client_id: null, mode: 'interval', refresher_interval_value: 30, refresher_interval_unit: 'days' },
      ],
      detByEmp, clientByDet,
    )
    expect(ctx.cadenceFor('g1', 'cur1', 'm1', MOD)).toEqual({ value: 30, unit: 'days', source: 'detachment' })
    expect(ctx.cadenceFor('g1', 'cur1', 'm2', MOD)).toEqual({ value: 12, unit: 'months', source: 'module' }) // other module
    expect(ctx.cadenceFor('g2', 'cur1', 'm1', MOD)).toEqual({ value: 12, unit: 'months', source: 'module' }) // other detachment
  })
  it('a guard with no detachment gets the module default', () => {
    const ctx = buildCadenceContext(
      [{ curriculum_id: 'cur1', module_id: null, detachment_id: null, client_id: 'c1', mode: 'interval', refresher_interval_value: 90, refresher_interval_unit: 'days' }],
      detByEmp, clientByDet,
    )
    expect(ctx.cadenceFor('g3', 'cur1', 'm1', MOD)).toEqual({ value: 12, unit: 'months', source: 'module' })
  })
})

// A failed override read must never look like "no overrides": the cohort readers use that answer to keep their
// tight SQL prefilter, so a swallowed error silently undercounts overdue guards (#2314).
describe('override reads fail loud', () => {
  // Minimal PostgREST-shaped stub: every chain method returns the builder; awaiting it yields `result`.
  const stub = (result: unknown) => {
    const b: any = {}
    for (const m of ['select', 'limit', 'in']) b[m] = () => b
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej)
    return { from: () => b }
  }

  it('hasCadenceOverrides rejects on a query error instead of answering "no overrides"', async () => {
    await expect(hasCadenceOverrides(stub({ data: null, error: { message: 'boom' } }))).rejects.toThrow('boom')
  })
  it('hasCadenceOverrides rejects on an error-less status 0 reply', async () => {
    await expect(hasCadenceOverrides(stub({ data: null, error: null, status: 0 }))).rejects.toThrow()
  })
  it('hasCadenceOverrides answers from the single probe row', async () => {
    expect(await hasCadenceOverrides(stub({ data: [], error: null, status: 200 }))).toBe(false)
    expect(await hasCadenceOverrides(stub({ data: [{ curriculum_id: 'c1' }], error: null, status: 200 }))).toBe(true)
  })
  it('loadCadenceContext rejects when an override chunk fails instead of dropping it', async () => {
    await expect(loadCadenceContext(stub({ data: null, error: { message: 'chunk down' } }), ['g1'], ['cur1'])).rejects.toThrow('chunk down')
  })
  // Two display surfaces (guard training page, employee-profile recert chip) keep rendering on a failed read:
  // without the fallback one transient PostgREST error puts the guard on the error boundary (#2351).
  it('loadCadenceContextOrDefaults falls back to module-default cadence and logs when the override read fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ctx = await loadCadenceContextOrDefaults(stub({ data: null, error: { message: 'chunk down' } }), ['g1'], ['cur1'], 'test-surface')
    expect(ctx.cadenceFor('g1', 'cur1', 'm1', MOD)).toEqual({ value: 12, unit: 'months', source: 'module' })
    expect(err).toHaveBeenCalledTimes(1)
    const [, detail] = err.mock.calls[0] as [string, { surface: string; error: Error }]
    expect(detail.surface).toBe('test-surface')
    expect(detail.error.message).toBe('chunk down')
    err.mockRestore()
  })
})
