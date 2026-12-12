export default { fixture: '', payload: 'select 1', arms: [{ check: Intl.DateTimeFormat().resolvedOptions().timeZone === 'UTC' ? 'SELECT 1;' : 'select 2' }] }
