export default {
  fixture: 'create table t();',
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- start', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'race', expect: 'pass', race: { s1: 'select 1;', s2: 'select 2;' } }],
}
