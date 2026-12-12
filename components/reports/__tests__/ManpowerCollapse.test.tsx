import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen, fireEvent } from '@testing-library/react'
import { ManpowerCollapseProvider, CollapsibleSA } from '../ManpowerCollapse'

function renderSa(readOnly: boolean) {
  render(
    <ManpowerCollapseProvider allSaKeys={['sa-1']}>
      <CollapsibleSA saKey="sa-1" saName="Nomifo, Raguno L." branchCount={2} readOnly={readOnly}>
        <button type="button">Assign guard</button>
      </CollapsibleSA>
    </ManpowerCollapseProvider>,
  )
  return screen.getByRole('button', { name: /nomifo, raguno l\./i })
}

describe('CollapsibleSA', () => {
  it('read-only: the SA header still toggles, the controls inside are disabled', () => {
    const header = renderSa(true)
    expect(header).not.toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Assign guard' })).toBeNull()

    fireEvent.click(header)
    expect(screen.getByRole('button', { name: 'Assign guard' })).toBeDisabled()

    fireEvent.click(header)
    expect(screen.queryByRole('button', { name: 'Assign guard' })).toBeNull()
  })

  it('editable: the controls inside stay enabled', () => {
    fireEvent.click(renderSa(false))
    expect(screen.getByRole('button', { name: 'Assign guard' })).not.toBeDisabled()
  })
})

// A disabled <fieldset> disables EVERY button under it, including an SA
// header — which left admins without Master Lists edit rights with a page
// whose per-SA headers were dead and only "Expand all" worked. The read-only
// gate belongs inside CollapsibleSA (its `readOnly` prop), never around it.
describe.each([
  'app/dashboard/reports/securityassistant/mcdonalds/manpower/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/manpower/page.tsx',
])('%s', (rel) => {
  const src = readFileSync(resolve(__dirname, '../../..', rel), 'utf8')
  const opens = [...src.matchAll(/<CollapsibleSA\b[^>]*>/g)]

  it('renders SA headers (mobile + desktop)', () => {
    expect(opens.length).toBe(2)
  })

  it('never nests a CollapsibleSA inside a <fieldset>', () => {
    for (const m of opens) {
      const before = src.slice(0, m.index)
      const depth = (before.match(/<fieldset\b/g) ?? []).length - (before.match(/<\/fieldset>/g) ?? []).length
      expect(depth, `fieldset depth at ${m[0]}`).toBe(0)
    }
  })

  it('passes the edit gate to every CollapsibleSA', () => {
    for (const m of opens) expect(m[0]).toMatch(/readOnly=\{!canEditMasterLists\}/)
  })
})
