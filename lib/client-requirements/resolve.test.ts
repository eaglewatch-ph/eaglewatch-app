import { describe, expect, it } from 'vitest'
import { resolveRequirements, toRequirementValues } from './resolve'

const values = (o: Record<string, unknown> = {}) => toRequirementValues(o)

// Failures caught: a reader showing the client's value over the site's own, or a lady-guard height leaking from the side that does not apply.
describe('resolveRequirements', () => {
  it('own value wins, else client, else null', () => {
    const client = values({ ojt_days: 3 })
    expect(resolveRequirements(client, values({ ojt_days: 5 })).values.ojt_days).toBe(5)
    expect(resolveRequirements(client, values()).values.ojt_days).toBe(3)
    expect(resolveRequirements(null, values()).values.ojt_days).toBeNull()
    expect(resolveRequirements(client, values({ ojt_days: 5 })).sources.ojt_days).toBe('detachment')
    expect(resolveRequirements(client, values()).sources.ojt_days).toBe('client')
    expect(resolveRequirements(null, values()).sources.ojt_days).toBeNull()
  })

  it('0, false and "None" are own values, not blanks', () => {
    const r = resolveRequirements(
      values({ ojt_days: 3, ppe_exposed: true, additional_req: 'Drug test' }),
      values({ ojt_days: 0, ppe_exposed: false, additional_req: 'None' }),
    )
    expect(r.values).toMatchObject({ ojt_days: 0, ppe_exposed: false, additional_req: 'None' })
  })

  it('blank text counts as unset', () => {
    const own = { ...values(), height_req: '  ' }
    expect(resolveRequirements(values({ height_req: "5'4" }), own).values.height_req).toBe("5'4")
  })

  it('a lady guard No never shows the client height', () => {
    const r = resolveRequirements(values({ lady_guard_required: true, lg_height_req: "5'3" }), values({ lady_guard_required: false }))
    expect(r.values).toMatchObject({ lady_guard_required: false, lg_height_req: null })
    expect(r.sources.lady_guard).toBe('detachment')
  })

  it('a null flag takes flag AND height from the client, ignoring a stored own height', () => {
    const client = values({ lady_guard_required: true, lg_height_req: "5'3" })
    const r = resolveRequirements(client, values({ lg_height_req: "5'1" }))
    expect(r.values).toMatchObject({ lady_guard_required: true, lg_height_req: "5'3" })
    expect(r.sources.lady_guard).toBe('client')
    expect(resolveRequirements(null, values({ lg_height_req: "5'1" })).values.lg_height_req).toBeNull()
  })

  it('numeric strings are coerced', () => {
    expect(resolveRequirements(null, values({ min_years_experience: '1.5' })).values.min_years_experience).toBe(1.5)
  })
})
