import { readFileSync } from 'node:fs'

export const wrap = (s) => s
// NOT the import.meta.url guard: an unrun read of a repo file that an allowance entry must not excuse.
if (process.argv[2] === '--load') {
  const file = 'lib/not-covered/x.json'
  wrap(readFileSync(file, 'utf8'))
}
