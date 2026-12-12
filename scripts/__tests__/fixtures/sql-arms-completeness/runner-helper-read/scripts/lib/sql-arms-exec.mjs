import fs from 'node:fs'
export const exec = () => fs.readFileSync('lib/not-covered/x.json', 'utf8')
