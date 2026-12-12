import { randomBytes } from 'node:crypto'
export default {
  fixture: `-- ${randomBytes(4).toString("hex")}`,
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
