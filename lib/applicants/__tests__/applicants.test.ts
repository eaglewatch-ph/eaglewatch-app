import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { STAGE_MOVES } from '../types'
import { COPY } from '../copy'
import { parseRegister } from '../validate'

const migration = fs.readFileSync(
  path.resolve(__dirname, '../../../supabase/migrations/20270405100000_applicants_line.sql'),
  'utf8',
)

describe('STAGE_MOVES', () => {
  // Catches: HR sees a status button that applicant_set_stage always refuses (or a missing one).
  it('equals the list the database accepts', () => {
    const block = migration.split('-- stage-moves:start')[1]?.split('-- stage-moves:end')[0] ?? ''
    const inDatabase = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`)
    const inPages = Object.entries(STAGE_MOVES).flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`))
    expect(inDatabase.length).toBeGreaterThan(0)
    expect(inPages.sort()).toEqual(inDatabase.sort())
  })
})

describe('parseRegister', () => {
  const good = {
    firstName: 'Juan',
    lastName: 'Sample',
    cell: '09000000001',
    position: 'security_guard',
    adult: true,
    consent: true,
    code: '1234',
    turnstileToken: null,
  }

  // Catches: a minor, a person who did not agree, or a number nobody can be reached on getting a place in line.
  it('refuses no age, no consent, a 9-digit cell and a 5-digit code', () => {
    expect(parseRegister(good).ok).toBe(true)
    expect(parseRegister({ ...good, adult: false })).toEqual({ ok: false, field: 'adult' })
    expect(parseRegister({ ...good, consent: false })).toEqual({ ok: false, field: 'consent' })
    expect(parseRegister({ ...good, cell: '900000001' })).toEqual({ ok: false, field: 'cell' })
    expect(parseRegister({ ...good, code: '12345' })).toEqual({ ok: false, field: 'code' })
  })
})

describe('COPY', () => {
  // Catches: an applicant who picked Filipino (or English) seeing a blank label or message.
  it('has the same keys in both languages, none empty', () => {
    const entries = (value: object, prefix = ''): [string, unknown][] =>
      Object.entries(value).flatMap(([key, v]) =>
        typeof v === 'object' && v ? entries(v, `${prefix}${key}.`) : [[`${prefix}${key}`, v] as [string, unknown]],
      )
    const en = entries(COPY.en)
    const fil = entries(COPY.fil)
    expect(fil.map(([key]) => key).sort()).toEqual(en.map(([key]) => key).sort())
    for (const [key, text] of [...en, ...fil]) expect(String(text).trim(), key).not.toBe('')
  })
})
