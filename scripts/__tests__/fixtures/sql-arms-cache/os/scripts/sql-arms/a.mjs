import os from 'node:os'
export default {
  fixture: `-- ${os.EOL.length}`,
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
