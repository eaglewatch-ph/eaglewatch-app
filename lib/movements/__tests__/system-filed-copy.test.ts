// [X1] The badge wording helper is called by a SERVER component (the profile's Movement History tab), so it must live
// in a plain module: a function exported from a 'use client' file reaches the server only as a client reference, and
// calling it there throws at render (vitest does not enforce that boundary, so a render test would pass anyway).
// These checks pin the module boundary itself.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

const COPY_MODULE = 'lib/movements/system-filed-copy.ts'
const BADGE = 'components/movements/SystemFiledBadge.tsx'
const HISTORY_TAB = 'app/dashboard/admin/human-resources/employees/[id]/movement-history/MovementHistoryTab.tsx'

/** True when the file's directive prologue (the leading run of string statements) holds 'use client'. */
function hasUseClient(source: string): boolean {
  const code = source.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')
  return /^(?:(?:'[^'\n]*'|"[^"\n]*")\s*;?\s*)*?['"]use client['"]/.test(code)
}

/** The import clause (`X, { y }`) of every `import … from '<spec>'` in the file. */
function importClauses(source: string, spec: string): string[] {
  // The clause may not contain a quote, so it can never run on into a neighbouring import.
  const re = new RegExp(`^import\\s+([^'"]+?)\\s+from\\s+['"]${spec.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}['"]`, 'gm')
  return [...source.matchAll(re)].map((m) => m[1])
}

describe('systemFiledBadgeCopy lives in a plain module', () => {
  it('the copy module carries no use-client directive', () => {
    expect(hasUseClient(read(COPY_MODULE))).toBe(false)
  })

  it('the detector sees a use-client directive (so the check above can fail)', () => {
    expect(hasUseClient(read(BADGE))).toBe(true)
    expect(hasUseClient("// note\n'use client'\nexport const a = 1")).toBe(true)
    expect(hasUseClient("'use strict'\n'use client'\nexport const a = 1")).toBe(true)
    expect(hasUseClient("import x from 'y'\n// 'use client'\nexport const a = 1")).toBe(false)
  })

  it('the server Movement History tab imports the helper from the copy module, not from the badge', () => {
    const tab = read(HISTORY_TAB)
    expect(hasUseClient(tab)).toBe(false) // still a server component
    expect(importClauses(tab, '@/lib/movements/system-filed-copy').join(' ')).toMatch(/\bsystemFiledBadgeCopy\b/)
    // from the client badge it may take the default component only, never a named function
    for (const clause of importClauses(tab, '@/components/movements/SystemFiledBadge')) {
      expect(clause).not.toContain('{')
    }
  })

  it('the badge component takes its wording from the copy module and exports no helper of its own', () => {
    const badge = read(BADGE)
    expect(importClauses(badge, '@/lib/movements/system-filed-copy').join(' ')).toMatch(/\bsystemFiledBadgeCopy\b/)
    expect(badge).not.toMatch(/export\s+(?:async\s+)?function\s+systemFiledBadgeCopy/)
  })

  it('the helper still gives the badge wording from the plain module', async () => {
    const { systemFiledBadgeCopy } = await import('../system-filed-copy')
    const { SYSTEM_ACTOR_ID } = await import('@/lib/system-actor')
    const { ROSTER_IMPORT_NOTES_PREFIX, LEAVE_SWEEP_NOTES_PREFIX } = await import('../system-filed')
    const ret = systemFiledBadgeCopy({
      submitted_by: SYSTEM_ACTOR_ID,
      notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)`,
      movement_type: 'assignment_order',
    })
    expect(ret?.label).toBe('Roster import')
    expect(ret?.note).toMatch(/nothing to print/)
    expect(
      systemFiledBadgeCopy({ submitted_by: SYSTEM_ACTOR_ID, notes: `${LEAVE_SWEEP_NOTES_PREFIX} leave`, movement_type: 'assignment_order' })
        ?.label,
    ).toBe('Auto-closed leave')
    expect(systemFiledBadgeCopy({ submitted_by: 'user-1', notes: ROSTER_IMPORT_NOTES_PREFIX })).toBeNull()
  })

  // Without a copy case an auto-filed Resignation would silently show no badge (the helper returns null for an unknown source).
  it('an auto-filed Resignation gets its own badge, and a person typing the same note does not', async () => {
    const { systemFiledBadgeCopy } = await import('../system-filed-copy')
    const { SYSTEM_ACTOR_ID } = await import('@/lib/system-actor')
    const { RESIGNATION_SWEEP_NOTES_PREFIX } = await import('../system-filed')
    const row = { submitted_by: SYSTEM_ACTOR_ID, notes: `${RESIGNATION_SWEEP_NOTES_PREFIX} (11 Dec 2026)`, movement_type: 'resigned' }
    expect(systemFiledBadgeCopy(row)).toEqual({
      label: 'From the resignation letter',
      text: "Filed automatically because the last working day on the guard's resignation letter passed with no Resignation movement. Discipline or Deployment checks it and acknowledges it, or cancels it if the guard is staying; nothing changes until then.",
    })
    expect(systemFiledBadgeCopy({ ...row, submitted_by: 'user-1' })).toBeNull()
  })
})
