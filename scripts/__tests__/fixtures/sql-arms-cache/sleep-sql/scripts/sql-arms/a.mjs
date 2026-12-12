export default {
  fixture: 'create table t();',
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select PG_SLEEP(0);',
  arms: [{ name: 'ok', expect: 'pass' }],
}
