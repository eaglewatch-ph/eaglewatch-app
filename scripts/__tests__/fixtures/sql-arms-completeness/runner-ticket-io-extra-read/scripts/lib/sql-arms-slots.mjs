// Fixture lib: the same fs call sites as the real ticket helpers in scripts/lib/sql-arms-slots.mjs.
import fs from 'node:fs'
import path from 'node:path'

function writeTicketFile(dir, file, text) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

function readTicketFiles(dir) {
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = path.join(dir, name)
    let data = null
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* unreadable: handled by the caller as garbage */ }
    out.push({ file, data })
  }
  return out
}

function unlinkTicket(file) {
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

export function sneaky(file) {
  return fs.readFileSync(file, 'utf8') // an unclassified read
}

export function useAll() {
  writeTicketFile('d', 'f', 'x')
  readTicketFiles('d')
  unlinkTicket('f')
}
