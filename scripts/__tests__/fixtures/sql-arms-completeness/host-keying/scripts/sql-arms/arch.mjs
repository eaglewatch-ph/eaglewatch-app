export default { fixture: '', payload: 'select 1', arms: [{ check: process.arch === 'x64' ? 'SELECT 1;' : 'select 2' }] }
