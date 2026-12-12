// Child process for lib/datetime/__tests__/pht-datetime.test.ts: formats the fixture's
// tzSubset cases under whatever TZ the parent set, and prints JSON. Output must not
// depend on the host zone.
import { readFileSync } from 'node:fs'
import { loadHelperInNode } from './load-pht-datetime.mjs'
import { decodeInput } from './pht-datetime-cases.mjs'

const fixture = JSON.parse(readFileSync(new URL('../../lib/datetime/__tests__/pht-datetime.fixtures.json', import.meta.url), 'utf8'))
const { formatPhtDateTime } = loadHelperInNode()
const results = fixture.cases.filter((c) => c.tzSubset).map((c) => ({
  id: c.id,
  out: c.opts === null ? formatPhtDateTime(decodeInput(c.input), c.preset) : formatPhtDateTime(decodeInput(c.input), c.preset, c.opts),
}))
process.stdout.write(JSON.stringify({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, results }))
