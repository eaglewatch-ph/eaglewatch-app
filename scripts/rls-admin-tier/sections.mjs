// scripts/rls-admin-tier/sections.mjs
// The `-- BEGIN UNIT` / `-- END UNIT` and `-- BEGIN RESTORE x` / `-- END RESTORE x` marker parser, shared by the
// unit-template checker and the dry-run wrapper's --section mode so both read the markers the same way.

export const MARKER = /^-- (BEGIN|END) (UNIT|RESTORE \w+)[ \t]*\r?$/
export const MARKERISH = /^--\s*(BEGIN|END)\s+(UNIT|RESTORE)\b/i

/** Pairs the BEGIN/END marker lines. Returns the sections ([label, body]) and any pairing problems. */
export function parseSections(sql, file) {
  const problems = []
  const sections = []
  let open = null // { label, startLine, body: string[] }
  sql.split('\n').forEach((line, idx) => {
    const m = line.match(MARKER)
    if (!m) {
      if (MARKERISH.test(line)) problems.push(`${file}:${idx + 1}: malformed unit marker "${line.trim()}" (expected exactly "-- BEGIN UNIT" / "-- END UNIT" or "-- BEGIN RESTORE x" / "-- END RESTORE x")`)
      else if (open) open.body.push(line)
      return
    }
    const [, kind, label] = m
    if (kind === 'BEGIN') {
      if (open) problems.push(`${file}:${idx + 1}: "-- BEGIN ${label}" while "${open.label}" (line ${open.startLine}) is still open`)
      open = { label, startLine: idx + 1, body: [] }
    } else if (!open) {
      problems.push(`${file}:${idx + 1}: "-- END ${label}" with no matching BEGIN`)
    } else if (open.label !== label) {
      problems.push(`${file}:${idx + 1}: "-- END ${label}" closes "-- BEGIN ${open.label}" (line ${open.startLine})`)
      open = null
    } else {
      sections.push([label, open.body.join('\n')])
      open = null
    }
  })
  if (open) problems.push(`${file}:${open.startLine}: "-- BEGIN ${open.label}" is never closed`)
  return { sections, problems }
}

/**
 * The SQL of one `-- BEGIN RESTORE <label>` … `-- END RESTORE <label>` section, markers excluded.
 * Returns { sql } or { error, labels } (unknown label, or a marker problem in the file).
 */
export function restoreSectionSql(sql, label, file = 'input') {
  const { sections, problems } = parseSections(sql, file)
  const labels = sections.filter(([l]) => l.startsWith('RESTORE ')).map(([l]) => l.slice('RESTORE '.length))
  if (problems.length) return { error: problems.join('\n'), labels }
  const hits = sections.filter(([l]) => l === `RESTORE ${label}`)
  if (hits.length !== 1) return { error: hits.length === 0 ? `no "-- BEGIN RESTORE ${label}" section in ${file}` : `${hits.length} "-- BEGIN RESTORE ${label}" sections in ${file}`, labels }
  return { sql: hits[0][1].trim() + '\n' }
}
