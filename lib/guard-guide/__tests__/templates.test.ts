// Ported from the supplied check-templates.ts: every template in the guide must
// parse, copy blank, fill and resolve its recipients.
import { describe, expect, it } from 'vitest'
import { SECTIONS as GUIDE, type Section, type Template } from '../guard-guide'
import { CONTACTS } from '../contacts'
import { emptyFields, initialValues, parseTemplate, renderBlank, renderFilled, resolveRecipient, type GuardProfile } from '../template-engine'

const NOW = new Date(Date.UTC(2026, 10, 5, 23, 5)) // 2026-11-06 07:05 PHT

const FULL: GuardProfile = {
  fullName: 'Test Guard One',
  surname: 'One',
  detachment: 'Sample Site',
  contactNo: '09001234567',
  prefix: 'LG',
  supervisor: { name: 'SO Sample', e164: '+639001234501' },
  sic: { name: 'SIC Sample', e164: '+639001234502' },
}

const SECTIONS: readonly Section[] = GUIDE
const templates: Template[] = SECTIONS.flatMap((s) => s.blocks).flatMap((b) => (b.type === 'template' ? [b.template] : []))

describe('guide content shape', () => {
  it('has 12 templates, 14 guard sections and 9 supervisor sections', () => {
    expect(templates).toHaveLength(12)
    expect(SECTIONS.filter((s) => s.audience === 'guard')).toHaveLength(14)
    expect(SECTIONS.filter((s) => s.audience === 'supervisor')).toHaveLength(9)
  })
})

describe.each(templates.map((t) => [t.id, t] as const))('template %s', (_id, t) => {
  const parsed = parseTemplate(t.body)

  it('blank equals the body with choices shown as [A / B]', () => {
    const bodyNorm = t.body.replace(/\[([^\]:|]+:)?\s*([^\]]*\|[^\]]*)\]/g, (_m, _l, opts: string) =>
      `[${opts.split('|').map((o) => o.trim()).join(' / ')}]`,
    )
    expect(renderBlank(parsed)).toBe(bodyNorm)
  })

  it('leaves no [...] token once every field is filled', () => {
    const all: Record<string, string> = {}
    for (const f of parsed.fields) all[f.id] = f.options ? f.options[0] : 'X'
    expect(renderFilled(parsed, all).match(/\[[^\]]*\]/g)).toBeNull()
  })

  it('puts the autofill values into the message', () => {
    const vals = initialValues(parsed, FULL, NOW)
    const filled = renderFilled(parsed, vals)
    for (const f of parsed.fields.filter((x) => x.autofill)) {
      const v = vals[f.id]
      expect(v, `${f.label} autofill`).not.toBe('')
      expect(filled).toContain(v)
    }
  })

  it('resolves every recipient to a phone when supervisor and SIC are known', () => {
    for (const r of t.sendTo) {
      const res = resolveRecipient(r, FULL, CONTACTS)
      expect(res.phone, `${r} phone`).toBeDefined()
    }
  })

  it('falls back to a label without a phone when supervisor and SIC are unknown', () => {
    const bare: GuardProfile = {}
    for (const r of t.sendTo.filter((x) => x === 'supervisor' || x === 'sic')) {
      const res = resolveRecipient(r, bare, CONTACTS)
      expect(res.label.length).toBeGreaterThan(0)
      expect(res.phone).toBeUndefined()
    }
  })
})

describe('rendered examples', () => {
  const find = (id: string) => {
    const t = templates.find((x) => x.id === id)
    if (!t) throw new Error(`no template ${id}`)
    return t
  }
  function fillRest(id: string) {
    const p = parseTemplate(find(id).body)
    const v: Record<string, string> = { ...initialValues(p, FULL, NOW) }
    p.fields.forEach((f, i) => {
      if (!v[f.id]) v[f.id] = f.options ? (f.options[1] ?? f.options[0]) : String(i)
    })
    return { p, v }
  }

  it('sound-off fills in the guard, site, date and time', () => {
    const { p, v } = fillRest('sound-off')
    const out = renderFilled(p, v)
    expect(out).toBe('LG One arrived at Sample Site at 0705H.')
    expect(out).not.toContain('SG/LG')
    expect(emptyFields(p, v)).toHaveLength(0)
  })

  it('SG or LG is a choice, so the message never reads "SG/LG"', () => {
    for (const id of ['sound-off', 'leave-application', 'rdo-recommendation']) {
      const p = parseTemplate(find(id).body)
      const prefix = p.fields.find((f) => f.label === 'Prefix')
      expect(prefix?.options, id).toEqual(['SG', 'LG'])
      const v: Record<string, string> = { ...initialValues(p, { ...FULL, prefix: undefined }, NOW) }
      expect(v[prefix!.id], `${id} is not guessed when the profile has no prefix`).toBe('')
      for (const choice of ['SG', 'LG']) {
        const out = renderFilled(p, { ...v, [prefix!.id]: choice })
        expect(out).toMatch(new RegExp(`\\b${choice} `))
        expect(out).not.toContain('SG/LG')
      }
    }
    const p = parseTemplate(find('sound-off').body)
    const prefix = p.fields[0]
    expect(renderFilled(p, { ...initialValues(p, FULL, NOW), [prefix.id]: 'SG' })).toBe('SG One arrived at Sample Site at 0705H.')
  })

  it('the viewer own prefix pre-selects SG or LG on the sound-off and leave application, and stays editable', () => {
    for (const [prefix, id] of [['LG', 'sound-off'], ['SG', 'sound-off'], ['LG', 'leave-application'], ['SG', 'leave-application']] as const) {
      const p = parseTemplate(find(id).body)
      const field = p.fields.find((f) => f.label === 'Prefix')!
      expect(field.autofill).toBe('prefix')
      const v = { ...initialValues(p, { ...FULL, prefix }, NOW) }
      expect(v[field.id]).toBe(prefix)
      expect(renderFilled(p, v)).toContain(`${prefix} `)
      const other = prefix === 'SG' ? 'LG' : 'SG'
      expect(renderFilled(p, { ...v, [field.id]: other })).toContain(`${other} `)
    }
    const p = parseTemplate(find('sound-off').body)
    expect(renderFilled(p, initialValues(p, { ...FULL, prefix: 'LG' }, NOW))).toBe('LG One arrived at Sample Site at 0705H.')
  })

  it('the RDO recommendation names somebody else, so the viewer prefix is never applied there', () => {
    const p = parseTemplate(find('rdo-recommendation').body)
    const field = p.fields.find((f) => f.label === 'Prefix')!
    expect(field.autofill).toBeUndefined()
    expect(initialValues(p, { ...FULL, prefix: 'LG' }, NOW)[field.id]).toBe('')
  })

  it('the supervisor relay leaves the guard name blank for a supervisor viewer', () => {
    const supervisor: GuardProfile = { ...FULL, fullName: 'Test Supervisor One' }
    const p = parseTemplate(find('concern-relay').body)
    const v = initialValues(p, supervisor, NOW)
    const guardName = p.fields.find((f) => f.label.startsWith('Pangalan ng Gwardiya'))
    expect(guardName, 'the guard name field').toBeDefined()
    expect(guardName?.autofill).toBeUndefined()
    expect(v[guardName!.id]).toBe('')
    expect(Object.values(v)).not.toContain('Test Supervisor One')
  })

  it('after-mounting-report fills in the autofilled fields and leaves no token', () => {
    const { p, v } = fillRest('after-mounting-report')
    const out = renderFilled(p, v)
    expect(out).toContain('Detachment: Sample Site')
    expect(out).toContain('Supervisor / SIC: Test Guard One')
    expect(out).toContain('Date: Nov 6, 2026')
    expect(out.match(/\[[^\]]*\]/g)).toBeNull()
  })

  it('leave-application asks for the time texted Post Deployment and puts it after the colon', () => {
    const p = parseTemplate(find('leave-application').body)
    const field = p.fields.find((f) => f.label === 'Date/Time Texted Post Deployment')
    expect(field, 'the Post Deployment field').toBeDefined()
    expect(field?.autofill).toBeUndefined()
    expect(p.fields.some((f) => f.label === 'Date/Time Texted Deployment')).toBe(false)

    const v: Record<string, string> = { ...initialValues(p, FULL, NOW), [field!.id]: 'Nov 6, 0705H' }
    const out = renderFilled(p, v)
    expect(out.split('\n')).toContain('Date/Time Texted Post Deployment: Nov 6, 0705H')
    expect(emptyFields(p, v).map((f) => f.id)).not.toContain(field!.id)
  })
})
