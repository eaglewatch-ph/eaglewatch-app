import fs from 'node:fs'

fs.readFile('lib/not-covered/x.json', 'utf8', () => {})
export default { fixture: '', payload: 'select 1', arms: [] }
