// Company directory person names, kept out of the code. The real names come from the build-time env var
// NEXT_PUBLIC_GUARD_GUIDE_NAMES (JSON map: contact id -> name); contacts.ts holds invented placeholders. Same shape and
// same production fail-closed check (next.config.ts) as directory-phones.ts. Pure and client-safe: no server imports.

export type DirectoryNames = Record<string, string>

export interface ParsedDirectoryNames {
  names: DirectoryNames
  error: string | null
}

function invalid(error: string): ParsedDirectoryNames {
  return { names: {}, error }
}

/** Parses the env JSON. Any malformed entry invalidates the whole map: never a partial one. Errors never echo values. */
export function parseDirectoryNames(raw: string | undefined): ParsedDirectoryNames {
  if (raw === undefined || raw.trim() === '') return { names: {}, error: null }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return invalid('not valid JSON')
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return invalid('not a JSON object')
  const names: DirectoryNames = {}
  for (const [id, name] of Object.entries(data)) {
    if (typeof name !== 'string' || name.trim() === '') return invalid(`entry "${id}" is not a non-empty string`)
    names[id] = name.trim()
  }
  return { names, error: null }
}

// Literal reference: Next inlines NEXT_PUBLIC_ vars only when written exactly like this.
const parsedEnv = parseDirectoryNames(process.env.NEXT_PUBLIC_GUARD_GUIDE_NAMES)

/** The env name for this contact, else the placeholder from contacts.ts. */
export function directoryName(id: string, placeholder: string): string {
  return parsedEnv.names[id] ?? placeholder
}

/** Problems with the env for a production build. Kinds and ids only, never names. */
export function checkDirectoryNames(raw: string | undefined, ids: readonly string[]): string[] {
  if (raw === undefined || raw.trim() === '') return ['NEXT_PUBLIC_GUARD_GUIDE_NAMES is missing']
  const { names, error } = parseDirectoryNames(raw)
  if (error !== null) return [`NEXT_PUBLIC_GUARD_GUIDE_NAMES is invalid: ${error}`]
  const problems: string[] = []
  for (const id of ids) if (!(id in names)) problems.push(`no name for directory contact "${id}"`)
  for (const id of Object.keys(names)) if (!ids.includes(id)) problems.push(`unknown contact id "${id}"`)
  return problems
}
