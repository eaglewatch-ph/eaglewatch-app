// Pure query parsing + filename building for the DDO PDF routes. No I/O — unit-tested.

export type DdoPdfQuery =
  | { kind: 'ids'; ids: string[] }
  | { kind: 'client'; client: string }
  | { kind: 'none' }

/** Parse a PDF route's searchParams. `?id=`/`?ids=` win over `?client=`.
 *  Ids are trimmed, de-duped, and emptied-out values dropped (id-first order). */
export function parseDdoPdfQuery(sp: URLSearchParams): DdoPdfQuery {
  const raw = [
    ...(sp.get('id') ? [sp.get('id') as string] : []),
    ...((sp.get('ids') ?? '').split(',')),
  ]
  const seen = new Set<string>()
  const ids: string[] = []
  for (const v of raw) {
    const t = v.trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    ids.push(t)
  }
  if (ids.length > 0) return { kind: 'ids', ids }

  const client = (sp.get('client') ?? '').trim()
  if (client) return { kind: 'client', client }

  return { kind: 'none' }
}

export type DdoPdfFilenameInput =
  | { kind: 'single'; ddoNo: string; today: string }
  | { kind: 'batch'; today: string }
  | { kind: 'client'; clientName: string; today: string }

/** Collapse a label to a filesystem/header-safe slug (keeps the casing). */
function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-+/g, '-')
}

/** Build the download filename for a DDO PDF response. */
export function ddoPdfFilename(input: DdoPdfFilenameInput): string {
  if (input.kind === 'single') return `DDO-${slug(input.ddoNo)}.pdf`
  if (input.kind === 'batch') return `Duty-Detail-Orders-${input.today}.pdf`
  const name = slug(input.clientName) || 'client-bundle'
  return `DDO-${name}-${input.today}.pdf`
}
