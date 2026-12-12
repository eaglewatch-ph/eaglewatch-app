import fs from 'node:fs'

const dir = 'lib/not-covered'
void fs.readFileSync(`${dir}/${['x'][0]}.json`, 'utf8')
export default { fixture: '', payload: 'select 1', arms: [] }
