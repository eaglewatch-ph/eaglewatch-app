import proc from 'node:process'
const { platform } = proc
export default { fixture: '', payload: 'select 1', arms: [{ check: platform === 'linux' ? 'SELECT 1;' : 'select 2' }] }
