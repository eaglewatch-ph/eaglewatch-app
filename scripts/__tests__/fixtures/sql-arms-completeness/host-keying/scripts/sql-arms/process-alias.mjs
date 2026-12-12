const p = process
export default { fixture: '', payload: 'select 1', arms: [{ check: p.platform === 'linux' ? 'SELECT 1;' : 'select 2' }] }
