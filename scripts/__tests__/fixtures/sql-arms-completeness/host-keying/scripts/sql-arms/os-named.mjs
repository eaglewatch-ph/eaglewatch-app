import { cpus } from 'node:os'
export default { fixture: '', payload: 'select 1', arms: [{ check: cpus().length > 2 ? 'SELECT 1;' : 'select 2' }] }
