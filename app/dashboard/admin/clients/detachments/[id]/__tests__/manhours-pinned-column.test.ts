import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// The Authorized Manhours list table lives in IdofLedgerTable (rendered for the current lines and again inside the
// "Ended lines" disclosure); its pinned first column is asserted on the source. Scope = the list (header "Request Date"),
// not the per-day grid in AuthorizedManhoursPanel.
const src = readFileSync('app/dashboard/admin/clients/detachments/[id]/IdofLedgerTable.tsx', 'utf8')

describe('Authorized Manhours list pins its first column', () => {
  it('header "Request Date" is sticky left-0 with an opaque background', () => {
    expect(src).toMatch(/<th className="[^"]*sticky left-0 z-10 bg-gray-50[^"]*">Request Date<\/th>/)
  })
  it('data rows pin the first cell on the SOLID row colour (tinted rows are translucent)', () => {
    expect(src).toMatch(/<td className=\{`[^`]*sticky left-0 z-10 \$\{solidBg\}[^`]*`\}>\s*<div className="flex items-center gap-1\.5">\s*\{isFlagged/)
  })
  it('the pending-approval ghost row pins its first cell too', () => {
    expect(src).toMatch(/<td className="[^"]*sticky left-0 z-10 bg-indigo-50[^"]*">\s*<div className="flex items-center gap-1\.5">\s*<span[^>]*>\s*Pending approval/)
  })
  it('the panel renders that table for both the current and the ended lines', () => {
    const panel = readFileSync('app/dashboard/admin/clients/detachments/[id]/AuthorizedManhoursPanel.tsx', 'utf8')
    expect(panel.match(/<IdofLedgerTable/g)).toHaveLength(2)
  })
})
