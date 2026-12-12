import fs from 'node:fs'
// try/catch: the file does not exist in the fixture; the recorder sees the attempt before the read.
try { fs.readFileSync('node_modules/pkg/data.json', 'utf8') } catch {}
export default { fixture: '', payload: 'select 1', arms: [] }
