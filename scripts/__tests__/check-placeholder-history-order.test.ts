import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The weekly production arm runs `--skip-without-url`. A malformed inventory must still fail it: parsing the inventory
// is offline and cheap, so it happens BEFORE the connection block that may exit 0 "SKIPPED".
const script = fileURLToPath(new URL('../check-placeholder-history.mjs', import.meta.url))
const realInventory = readFileSync(fileURLToPath(new URL('../../lib/dmc/placeholder-history-inventory.json', import.meta.url)), 'utf8')

function run(inventoryText: string) {
  const dir = mkdtempSync(join(tmpdir(), 'phist-'))
  const file = join(dir, 'inventory.json')
  writeFileSync(file, inventoryText)
  const env: NodeJS.ProcessEnv = { ...process.env, PLACEHOLDER_HISTORY_INVENTORY_FILE: file }
  delete env.DATABASE_URL
  return spawnSync(process.execPath, [script, '--skip-without-url'], { env, encoding: 'utf8' })
}

describe('check-placeholder-history — inventory is parsed before the skip-without-url exit', () => {
  it('a malformed inventory fails the arm even when there is no database URL', () => {
    const bad = JSON.parse(realInventory)
    bad.checked[0].seenBy = 'everyone'
    const r = run(JSON.stringify(bad))
    expect(r.status).not.toBe(0)
    expect(`${r.stderr}${r.stdout}`).toMatch(/bad seenBy/)
  })
  it('the real inventory with no database URL still skips cleanly (exit 0, SKIPPED)', () => {
    const r = run(realInventory)
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/SKIPPED/)
  })
})
