import fs from 'node:fs'

export const later = () => fs.readFileSync('lib/not-covered/x.json', 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }
