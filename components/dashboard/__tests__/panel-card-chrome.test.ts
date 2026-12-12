import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// Tailwind v4 makes a bare `border` class currentColor (black). The detachment page's panels must use the
// standard grey card instead. A bare `border` is a width token with no colour utility in the same class
// expression (border-b, border-gray-200, md:border, … do not count).
const FILES = [
  'components/dashboard/DarEnrollmentSection.tsx',
  'components/dashboard/ArrivalSoundoffSection.tsx',
  'components/dashboard/DarCoverageSection.tsx',
  'components/admin/IdofMismatchWidget.tsx',
  'app/dashboard/admin/clients/detachments/[id]/AssignedTrainingTracks.tsx',
  'app/dashboard/admin/clients/detachments/[id]/SubDetachmentsPanel.tsx',
]
const BARE = /(?<![\w:\-[./])border(?![\w\-\]/])/ // a bare `border` width token
const COLOUR = /(?<![\w-])border-(?:[a-z]+-\d{2,3}|white|black|transparent|current|inherit)(?![\w-])/
const classExprs = (src: string) => src.match(/class(Name)?=(\{[^}]*\}|"[^"]*"|'[^']*')|cn\([^)]*\)/g) ?? []
const bareBorderExprs = (src: string) => classExprs(src).filter((c) => BARE.test(c) && !COLOUR.test(c))

describe('bareBorderExprs (guard self-test)', () => {
  it('flags a width utility with no colour', () => {
    expect(bareBorderExprs('<div className="border rounded p-4" />')).toHaveLength(1)
    expect(bareBorderExprs(`cn(TAP_MD, "w-full border rounded px-2 py-1")`)).toHaveLength(1)
  })
  it('accepts a width utility that has a colour', () => {
    expect(bareBorderExprs('<div className="rounded-xl border border-gray-200 bg-white" />')).toEqual([])
  })
  it('ignores side-only and variant borders', () => {
    expect(bareBorderExprs('<div className="border-b border-gray-200" />')).toEqual([])
    expect(bareBorderExprs('<div className="md:border" />')).toEqual([])
  })
})

describe('detachment page panels use the standard grey card, not a bare (black) border', () => {
  for (const f of FILES) {
    it(f, () => {
      const hits = bareBorderExprs(readFileSync(f, 'utf8'))
      expect(hits, hits.join('\n')).toEqual([])
    })
  }
  it('the section panels are rounded-xl border border-gray-200 bg-white', () => {
    for (const f of [
      'components/dashboard/DarEnrollmentSection.tsx',
      'components/dashboard/ArrivalSoundoffSection.tsx',
      'components/dashboard/DarCoverageSection.tsx',
    ]) {
      expect(readFileSync(f, 'utf8')).toContain('rounded-xl border border-gray-200 bg-white p-4')
    }
  })
})

const SAVES_IMMEDIATELY = [
  'components/dashboard/DarCoverageSection.tsx',
  'app/dashboard/admin/clients/detachments/[id]/ShiftTimesEditor.tsx',
  'app/dashboard/admin/clients/detachments/[id]/supervisors-tab/AllowanceTable.tsx',
]
describe('panels that save on their own carry the "Saves immediately" label', () => {
  for (const f of SAVES_IMMEDIATELY) {
    it(f, () => expect(readFileSync(f, 'utf8')).toContain('>Saves immediately.</p>'))
  }
})

// These two have a switch that saves at once PLUS fields with their own save button, so a blanket
// "Saves immediately." would be untrue. The label must name exactly what saves at once and what needs a press.
describe('panels with a switch plus a separate save say exactly what saves when', () => {
  it('Arrival Sound-off: the switch saves at once, the times need "Save windows"', () => {
    const src = readFileSync('components/dashboard/ArrivalSoundoffSection.tsx', 'utf8')
    expect(src).toContain('The switch saves immediately; the times save when you press Save windows.</p>')
    expect(src).toContain("'Save windows'")
    expect(src).not.toContain('>Saves immediately.</p>')
  })
  it('DAR Enrollment: the switch saves at once, a changed date needs its Save button', () => {
    const src = readFileSync('components/dashboard/DarEnrollmentSection.tsx', 'utf8')
    expect(src).toContain('The switch saves immediately; a changed date saves when you press its Save (tick) button.</p>')
    expect(src).not.toContain('>Saves immediately.</p>')
  })
})
