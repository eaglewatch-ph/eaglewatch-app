import { readFile } from 'node:fs/promises'
await readFile('lib/not-covered/x.json', 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }
