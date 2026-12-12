import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseIdofForm } from '@/app/dashboard/admin/clients/detachments/[id]/idofs/parse-idof-form'

// save_idof_entry writes ONLY a whitelist of columns. The whitelist must be exactly the keys the form parser produces (minus detachment_id,
// which is its own argument) plus photo_urls and the importer-shared synthetic_end_date, or a field silently stops saving / a stray key lands.
const SQL = readFileSync(join(process.cwd(), 'supabase/migrations/20261122100000_idof_auto_close_choice.sql'), 'utf8')

describe('save_idof_entry whitelist', () => {
  it('equals the parseIdofForm keys (without detachment_id) plus photo_urls and synthetic_end_date', () => {
    const block = /v_allowed constant text\[\] := ARRAY\[([\s\S]*?)\];/.exec(SQL)
    expect(block, 'whitelist in the migration').not.toBeNull()
    const sqlKeys = [...block![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()
    const parserKeys = Object.keys(parseIdofForm(new FormData(), 'd1', '2026-11-13')).filter((k) => k !== 'detachment_id')
    expect(sqlKeys).toEqual([...parserKeys, 'photo_urls', 'synthetic_end_date'].sort())
  })

  it('the answer columns can never come from p_row', () => {
    const block = /v_allowed constant text\[\] := ARRAY\[([\s\S]*?)\];/.exec(SQL)![1]
    for (const k of ['auto_close_when_ended', 'auto_close_answered_by', 'auto_close_answered_at', 'id', 'created_at', 'created_by', 'augmentation_report_id', 'import_source', 'detachment_id']) {
      expect(block, k).not.toContain(`'${k}'`)
    }
  })
})
