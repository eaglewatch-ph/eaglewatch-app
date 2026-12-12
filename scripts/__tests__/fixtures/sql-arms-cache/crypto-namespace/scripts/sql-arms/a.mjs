import * as c from 'node:crypto'
export default {
  fixture: `-- ${typeof c.createHash}`,
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
