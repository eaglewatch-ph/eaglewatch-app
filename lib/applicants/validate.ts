// lib/applicants/validate.ts
//
// The sign-up as the form sends it and as the route accepts it. Pure: the page and the route share it.
// `applicant_register` checks the same things again; this one names the field to fix.

import { normalizeMobile } from '@/lib/website-leads/applicant-status'
import { POSITION_KEYS, type PositionKey, type RegisterField, type RegisterInput } from './types'

const MAX_NAME = 60

/** 1 to 60 characters with at least one letter or digit (the database builds its matching key from those). */
function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return [...name].length <= MAX_NAME && /[\p{L}\p{N}]/u.test(name) ? name : null
}

export function parseRegister(
  body: unknown,
): { ok: true; value: RegisterInput } | { ok: false; field: RegisterField } {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>

  const firstName = cleanName(input.firstName)
  const lastName = cleanName(input.lastName)
  if (firstName === null || lastName === null) return { ok: false, field: 'name' }

  const nsn = typeof input.cell === 'string' ? normalizeMobile(input.cell) : ''
  if (!/^9\d{9}$/.test(nsn)) return { ok: false, field: 'cell' }

  const position = input.position
  if (!POSITION_KEYS.includes(position as PositionKey)) return { ok: false, field: 'position' }

  if (input.adult !== true) return { ok: false, field: 'adult' }
  if (input.consent !== true) return { ok: false, field: 'consent' }

  const code = input.code
  if (typeof code !== 'string' || !/^\d{4}$/.test(code)) return { ok: false, field: 'code' }

  return {
    ok: true,
    value: {
      firstName,
      lastName,
      cell: `0${nsn}`,
      position: position as PositionKey,
      adult: true,
      consent: true,
      code,
      turnstileToken: typeof input.turnstileToken === 'string' && input.turnstileToken ? input.turnstileToken : null,
    },
  }
}
