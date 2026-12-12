import type { Phone } from './contacts'

// Company directory mobiles, kept out of the code. The real numbers come from the build-time env var
// NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES (JSON map: contact id -> phones); contacts.ts holds placeholders. Pure and
// client-safe: no server imports.

export type DirectoryPhones = Record<string, Phone[]>

export interface ParsedDirectoryPhones {
  phones: DirectoryPhones
  error: string | null
}

const E164_PH_MOBILE = /^\+63\d{10}$/

function invalid(error: string): ParsedDirectoryPhones {
  return { phones: {}, error }
}

/** Parses the env JSON. Any malformed entry invalidates the whole map: never a partial one. Errors never echo values. */
export function parseDirectoryPhones(raw: string | undefined): ParsedDirectoryPhones {
  if (raw === undefined || raw.trim() === '') return { phones: {}, error: null }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return invalid('not valid JSON')
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return invalid('not a JSON object')
  const phones: DirectoryPhones = {}
  for (const [id, list] of Object.entries(data)) {
    if (!Array.isArray(list) || list.length === 0) return invalid(`entry "${id}" is not a non-empty array`)
    const parsed: Phone[] = []
    for (const p of list) {
      if (typeof p !== 'object' || p === null || Array.isArray(p)) return invalid(`entry "${id}" has a bad phone`)
      const { display, e164, network, ...rest } = p as Record<string, unknown>
      if (Object.keys(rest).length > 0) return invalid(`entry "${id}" has an unknown phone field`)
      if (typeof display !== 'string' || display.trim() === '') return invalid(`entry "${id}" has a bad display`)
      if (typeof e164 !== 'string' || !E164_PH_MOBILE.test(e164)) return invalid(`entry "${id}" has a bad e164`)
      // display and e164 must be the same number (+63XXXXXXXXXX <=> 0XXXXXXXXXX, or 63XXXXXXXXXX): other surfaces dial display.
      if (display.replace(/\D/g, '').replace(/^63/, '0') !== `0${e164.slice(3)}`) return invalid(`entry "${id}" has a display that does not match its e164`)
      if (network !== undefined && network !== 'Globe' && network !== 'Smart') return invalid(`entry "${id}" has a bad network`)
      parsed.push(network === undefined ? { display, e164 } : { display, e164, network })
    }
    phones[id] = parsed
  }
  return { phones, error: null }
}

// Literal reference: Next inlines NEXT_PUBLIC_ vars only when written exactly like this.
const parsedEnv = parseDirectoryPhones(process.env.NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES)

/** The env entry for this contact, else the placeholder from contacts.ts. */
export function directoryPhones(id: string, placeholder: readonly Phone[]): readonly Phone[] {
  return parsedEnv.phones[id] ?? placeholder
}

/** Problems with the env for a production build. Kinds and ids only, never numbers. */
export function checkDirectoryPhones(raw: string | undefined, ids: readonly string[]): string[] {
  if (raw === undefined || raw.trim() === '') return ['NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES is missing']
  const { phones, error } = parseDirectoryPhones(raw)
  if (error !== null) return [`NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES is invalid: ${error}`]
  const problems: string[] = []
  for (const id of ids) if (!(id in phones)) problems.push(`no entry for directory contact "${id}"`)
  for (const id of Object.keys(phones)) if (!ids.includes(id)) problems.push(`unknown contact id "${id}"`)
  return problems
}
