import proc from 'node:process'
export default { fixture: '', payload: 'select 1', arms: [{ check: proc.platform === 'linux' ? 'SELECT 1;' : 'select 2' }] }
