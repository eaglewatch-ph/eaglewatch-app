import * as o from 'os'
export default { fixture: '', payload: 'select 1', arms: [{ check: o.platform() === 'linux' ? 'SELECT 1;' : 'select 2' }] }
