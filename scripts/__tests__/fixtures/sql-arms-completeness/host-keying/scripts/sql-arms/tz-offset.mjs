export default { fixture: '', payload: 'select 1', arms: [{ check: new Date().getTimezoneOffset() === 0 ? 'SELECT 1;' : 'select 2' }] }
