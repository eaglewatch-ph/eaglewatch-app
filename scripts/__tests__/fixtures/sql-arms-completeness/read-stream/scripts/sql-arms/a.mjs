import fs from 'node:fs'

void fs.createReadStream('lib/not-covered/x.json').on('error', () => {})
export default { fixture: '', payload: 'select 1', arms: [] }
