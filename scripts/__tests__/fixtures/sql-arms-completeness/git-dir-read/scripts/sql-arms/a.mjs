import fs from 'node:fs'
try { fs.readFileSync('.git/HEAD', 'utf8') } catch {}
export default { fixture: '', payload: 'select 1', arms: [] }
