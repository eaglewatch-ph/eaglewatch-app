import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cardsForRole } from '../resolve'
import { ROLE_HOME_CARDS } from '../registry'

describe('sa-ended-manhours registry entry', () => {
  it('is registered for the sa role only, right after sa-closed-store-guards', () => {
    const entries = ROLE_HOME_CARDS.filter((c) => c.key === 'sa-ended-manhours')
    expect(entries).toHaveLength(1)
    expect(entries[0].roles).toEqual(['sa'])
    expect(entries[0].title).toBe('Manhours ended')
    const sa = cardsForRole('sa').map((c) => c.key)
    expect(sa[sa.indexOf('sa-closed-store-guards') + 1]).toBe('sa-ended-manhours')
    for (const role of ['guard', 'supervisor', 'discipline_officer'] as const) {
      expect(cardsForRole(role).map((c) => c.key)).not.toContain('sa-ended-manhours')
    }
  })
})

// The service-role client may exist ONLY inside the server component that returns the sanitized projection.
describe('service-role client confinement (source)', () => {
  const root = path.resolve(__dirname, '../../../..')
  const ADMIN_IMPORT = /from\s+['"]@\/lib\/supabase\/admin['"]/
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(p)
      return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : []
    })

  it('EndedManhoursCard.tsx imports it; no other SA-home file or auto-close reader module does', () => {
    const card = path.join(root, 'components/sa-home/cards/EndedManhoursCard.tsx')
    const autoCloseLib = ['auto-close.ts', 'auto-close-settings.ts', 'auto-close-readiness.ts'].map((n) => path.join(root, 'lib/detachments', n))
    const files = [...walk(path.join(root, 'components/sa-home')), ...autoCloseLib]
    const importers = files.filter((f) => ADMIN_IMPORT.test(fs.readFileSync(f, 'utf8')))
    expect(importers.map((f) => path.relative(root, f))).toEqual(['components/sa-home/cards/EndedManhoursCard.tsx'])
    const src = fs.readFileSync(card, 'utf8')
    expect(src).not.toMatch(/^['"]use client['"]/m)
  })

  it('the registry stays a plain server-component list: SaHomeView never imports the card or the admin client', () => {
    const view = fs.readFileSync(path.join(root, 'components/sa-home/SaHomeView.tsx'), 'utf8')
    expect(view).not.toMatch(/EndedManhoursCard|supabase\/admin/)
  })
})
