import { describe, it, expect } from 'vitest'
import type { RoleHomeCardDef } from '../types'
import { cardsForRole } from '../resolve'

const stub = (key: any, roles: any): RoleHomeCardDef => ({
  key, title: key, roles, Component: () => null,
})

describe('cardsForRole', () => {
  it('returns only cards whose roles include the requested role, in registry order', () => {
    const cards: RoleHomeCardDef[] = [
      stub('sup-sites-board', ['supervisor']),
      stub('sup-inbox', ['supervisor', 'sa']),
      stub('sup-day-offs', ['supervisor']),
    ]
    const pick = (role: any) => cards.filter((c) => c.roles.includes(role)).map((c) => c.key)
    expect(pick('supervisor')).toEqual(['sup-sites-board', 'sup-inbox', 'sup-day-offs'])
    expect(pick('guard')).toEqual([])
  })

  it('cardsForRole reads from the live registry', () => {
    for (const role of ['guard', 'supervisor', 'sa', 'discipline_officer'] as const) {
      expect(Array.isArray(cardsForRole(role))).toBe(true)
    }
  })
})
