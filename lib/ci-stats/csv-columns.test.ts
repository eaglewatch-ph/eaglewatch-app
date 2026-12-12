import { describe, it, expect } from 'vitest'
import { CI_CSV_COLUMNS, CI_SCHEMA } from './csv-columns'

describe('CI_SCHEMA (published export schema block)', () => {
  it('is version 2: the JSON export gained by_sa ai_* keys', () => {
    expect(CI_SCHEMA.version).toBe(2)
  })

  it('describes the ai_* keys and states the CSV column order is unchanged', () => {
    const note = CI_SCHEMA.ai_keys
    for (const key of ['ai_checked', 'ai_proposed', 'ai_accepted']) expect(note).toContain(key)
    expect(note).toContain('by_sa')
    expect(note).toMatch(/omitted/i)
    expect(note).toMatch(/CSV column order is unchanged/i)
  })

  it('leaves the CSV columns free of ai_* (the column order is published)', () => {
    expect(CI_CSV_COLUMNS.some((c) => c.startsWith('ai_'))).toBe(false)
    expect(CI_SCHEMA.csv_columns).toBe(CI_CSV_COLUMNS)
  })
})
