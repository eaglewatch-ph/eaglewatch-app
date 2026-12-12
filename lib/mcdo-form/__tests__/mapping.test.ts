import { describe, expect, it } from 'vitest'
import type { FormDefinition } from '../types'
import { resolveQuestions } from '../definition'
import { resolveMcdoType, type MappingRow } from '../mapping'
import raw from './fixtures/form-def.synthetic.json'

const r = resolveQuestions(raw as unknown as FormDefinition)
if (!r.ok) throw new Error('fixture does not resolve')
const q = r.q

const rows: MappingRow[] = [
  { ourColour: 'red', ourType: 'CCTV', mcdoType: 'Defective CCTV System', ongoing: true, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Lock and Keys', mcdoType: 'Lost/damaged Lock and Keys *', ongoing: false, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Defective Equipment / Security Hardware', mcdoType: 'Breakdown of Major Equipment', ongoing: true, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Security Policy Violations', mcdoType: null, ongoing: false, caseClosed: false, active: true },
  { ourColour: 'orange', ourType: 'Fake Bill', mcdoType: 'Fake Bill Detector', ongoing: false, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Bomb Scare', mcdoType: 'Bomb Threat', ongoing: false, caseClosed: false, active: true },
  { ourColour: 'red', ourType: 'Retired Type', mcdoType: 'Robbery', ongoing: false, caseClosed: false, active: false },
]
const noOverride = null

describe('resolveMcdoType', () => {
  it('maps red/CCTV', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'CCTV', overrideMcdoType: noOverride }, rows, q)).toEqual({
      ok: true, mcdoColour: 'red', mcdoType: 'Defective CCTV System', ongoing: true, caseClosed: false,
    })
  })

  it('maps the catch-all Lock and Keys and Defective Equipment types', () => {
    const a = resolveMcdoType({ ourColour: 'red', ourType: 'Lock and Keys', overrideMcdoType: null }, rows, q)
    expect(a).toMatchObject({ ok: true, mcdoType: 'Lost/damaged Lock and Keys *' })
    const b = resolveMcdoType({ ourColour: 'red', ourType: 'Defective Equipment / Security Hardware', overrideMcdoType: null }, rows, q)
    expect(b).toMatchObject({ ok: true, mcdoType: 'Breakdown of Major Equipment', ongoing: true })
  })

  it('carries the send-as-CASE-CLOSED tick; an override with no mapping row is false', () => {
    const ticked: MappingRow[] = [{ ourColour: 'red', ourType: 'Lock and Keys', mcdoType: 'Lost/damaged Lock and Keys *', ongoing: false, caseClosed: true, active: true }]
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Lock and Keys', overrideMcdoType: null }, ticked, q)).toMatchObject({ ok: true, caseClosed: true })
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'No Row', overrideMcdoType: 'Robbery' }, ticked, q)).toMatchObject({ ok: true, caseClosed: false })
  })

  it('holds a type with no McDo match', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Security Policy Violations', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'held_type' })
  })

  it('holds a type with no mapping row, and an inactive row', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Unknown', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'held_type' })
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Retired Type', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'held_type' })
  })

  it('an override beats a null mapping and takes the colour of the question that holds it', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Security Policy Violations', overrideMcdoType: 'Robbery' }, rows, q))
      .toEqual({ ok: true, mcdoColour: 'orange', mcdoType: 'Robbery', ongoing: false, caseClosed: false })
  })

  it('an override beats a different mapping', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'CCTV', overrideMcdoType: 'Lost Item' }, rows, q))
      .toMatchObject({ ok: true, mcdoColour: 'green', mcdoType: 'Lost Item' })
  })

  it('an override that is not a live choice is form_changed', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'CCTV', overrideMcdoType: 'Nope' }, rows, q))
      .toEqual({ ok: false, hold: 'form_changed' })
  })

  it('an override works without a classification', () => {
    expect(resolveMcdoType({ ourColour: null, ourType: null, overrideMcdoType: 'Lost Item' }, rows, q))
      .toMatchObject({ ok: true, mcdoColour: 'green' })
  })

  it('null colour or type without an override is no_classification', () => {
    expect(resolveMcdoType({ ourColour: null, ourType: 'CCTV', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'no_classification' })
    expect(resolveMcdoType({ ourColour: 'red', ourType: null, overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'no_classification' })
    expect(resolveMcdoType({ ourColour: 'red', ourType: '  ', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'no_classification' })
  })

  it('a seed string off by trailing whitespace is form_changed, not silently fixed', () => {
    // live choice is "Fake Bill Detector " (trailing space); the seed has none
    expect(resolveMcdoType({ ourColour: 'orange', ourType: 'Fake Bill', overrideMcdoType: null }, rows, q))
      .toEqual({ ok: false, hold: 'form_changed' })
  })

  it('a Red our-type mapped to a Blue McDo type sends the blue colour', () => {
    expect(resolveMcdoType({ ourColour: 'red', ourType: 'Bomb Scare', overrideMcdoType: null }, rows, q))
      .toMatchObject({ ok: true, mcdoColour: 'blue', mcdoType: 'Bomb Threat' })
  })
})
