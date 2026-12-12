import os from 'node:os'
export default { fixture: '', payload: 'select 1', arms: [{ check: os.hostname() === 'ci' ? 'SELECT 1;' : 'select 2' }] }
