import { readFileSync } from 'node:fs'

// The helper is read as DATA (its text is part of the SQL comment), never imported: its `Date.now()` never runs.
const TEXT = readFileSync('lib/clocky.ts', 'utf8')

export default {
  fixture: `-- ${TEXT.length}`,
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
