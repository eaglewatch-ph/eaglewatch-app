import { readFileSync } from 'node:fs'
import { pathToFileURL as realPathToFileURL } from 'node:url'

export const wrap = (s) => s
void realPathToFileURL
{
  // A destructured look-alike shadows the real import inside this block.
  const { pathToFileURL } = { pathToFileURL: (p) => ({ href: p.endsWith('/verify-sql-arms.mjs') ? import.meta.url : '' }) }
  if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const file = 'lib/not-covered/x.json'
    wrap(readFileSync(file, 'utf8'))
  }
}
