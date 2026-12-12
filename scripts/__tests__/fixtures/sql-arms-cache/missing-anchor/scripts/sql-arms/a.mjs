export default {
  fixture: '',
  payloadFrom: { file: 'supabase/migrations/m.sql', from: '-- nowhere', to: '-- end' },
  check: 'select 1;',
  arms: [{ name: 'ok', expect: 'pass' }],
}
