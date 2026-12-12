export default { fixture: '', payload: 'select 1', arms: [{ check: process['platform'] === 'linux' ? 'SELECT 1;' : 'select 2' }] }
