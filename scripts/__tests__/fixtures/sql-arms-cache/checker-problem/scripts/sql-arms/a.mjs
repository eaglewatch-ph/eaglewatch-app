import { readdirSync } from 'node:fs'

export default {
  fixture: `-- ${readdirSync('supabase').length}`,
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
