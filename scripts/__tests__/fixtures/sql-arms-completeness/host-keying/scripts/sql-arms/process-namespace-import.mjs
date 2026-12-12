import * as p from 'process'
export default { fixture: '', payload: 'select 1', arms: [{ check: p.arch === 'x64' ? 'SELECT 1;' : 'select 2' }] }
