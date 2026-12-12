export default { fixture: '', payload: 'select 1', arms: [{ check: process.cwd().startsWith('/home') ? 'SELECT 1;' : 'select 2' }] }
