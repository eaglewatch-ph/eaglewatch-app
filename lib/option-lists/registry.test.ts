import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { normalizeOptionLabel, optionLabelLength, validateOptionLabel, sameOptionLabel, isOptionListKey, OPTION_LISTS, OPTION_LIST_KEYS, OPTION_LABEL_MAX, OPTION_WS_SOURCE } from './registry'
import cases from './normalisation-cases.json'

describe('option-list registry', () => {
  it('normalises like the SQL: trim + collapse whitespace', () => {
    expect(normalizeOptionLabel('  Pasig \t  City ')).toBe('Pasig City')
  })
  // The SAME cases the SQL arm runs (lib/option-lists/normalisation-cases.json),
  // so both implementations are proven against identical inputs.
  it.each(cases)('normalises %j exactly like the SQL', ({ input, expected }) => {
    expect(normalizeOptionLabel(input)).toBe(expected)
  })
  it('counts length in code points, like char_length()', () => {
    expect(optionLabelLength('😀'.repeat(300))).toBe(300)
    expect(validateOptionLabel('😀'.repeat(300)).ok).toBe(true)
    expect(validateOptionLabel('😀'.repeat(301)).ok).toBe(false)
  })
  it('validates empty and over-long labels', () => {
    expect(validateOptionLabel('   ')).toEqual({ ok: false, error: 'Enter a name.' })
    expect(validateOptionLabel('x'.repeat(301))).toEqual({ ok: false, error: 'Keep it to 300 characters or fewer.' })
    expect(validateOptionLabel(' Makati ')).toEqual({ ok: true, label: 'Makati' })
  })
  it('compares case- and space-insensitively', () => {
    expect(sameOptionLabel('paranaque ', 'Paranaque')).toBe(true)
    expect(sameOptionLabel('Paranaque', 'Parañaque')).toBe(false)
  })
  it('knows exactly the five list keys the SQL CHECK allows', () => {
    expect([...OPTION_LIST_KEYS].sort()).toEqual(['city', 'offense', 'religion', 'uniform_item', 'uniform_type'])
    expect(isOptionListKey('city')).toBe(true)
    expect(isOptionListKey('planet')).toBe(false)
  })
  it('city needs ALL three sections to manage, ANY to add', () => {
    expect(OPTION_LISTS.city.manageSections).toEqual(['clients', 'human-resources', 'deployment'])
    expect(OPTION_LISTS.city.addSections).toEqual(['clients', 'human-resources', 'deployment'])
    expect(OPTION_LISTS.uniform_type.manageSections).toEqual(['clients'])
  })
  it('SQL CHECK and registry agree', () => {
    const sql = readFileSync('supabase/migrations/20261006160000_option_lists.sql', 'utf8')
    for (const k of OPTION_LIST_KEYS) expect(sql).toContain(`'${k}'`)
    expect(sql).toContain(`char_length(label) <= ${OPTION_LABEL_MAX}`)
    // The TS class IS the SQL class: the migration's E'' literal is the TS
    // regex source with every backslash doubled.
    expect(sql).toContain(OPTION_WS_SOURCE.replaceAll('\\', '\\\\'))
  })
})
