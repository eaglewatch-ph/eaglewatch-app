import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const wrap = (s) => s
// The module's own command line: never runs when a spec imports it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.argv[2]
  process.stdout.write(wrap(readFileSync(file, 'utf8')))
}
