import os from 'node:os'
const o = os
export default { fixture: '', payload: 'select 1', arms: [{ check: o.EOL ? 'SELECT 1;' : 'select 2' }] }
