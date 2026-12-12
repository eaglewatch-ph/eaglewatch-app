// Phone readability of the blocks: the stacked table, the callout's non-colour tone cue, the consequence tag.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { CalloutBlock } from '../blocks/CalloutBlock'
import { RulesBlock } from '../blocks/RulesBlock'
import { TableBlock } from '../blocks/TableBlock'
import { BlockTitle } from '../blocks/BlockTitle'

afterEach(() => cleanup())

const COLUMNS = ['Time after shift start', 'What it means']
const ROWS = [
  ['0-15 min', 'Grace period'],
  ['16 min or more', 'AWOL'],
]

describe('TableBlock', () => {
  it('stacks each row as a dl card below sm: header as dt, cell as dd, nothing scrolls sideways', () => {
    render(<TableBlock title="Be on time" columns={COLUMNS} rows={ROWS} />)
    const stacked = screen.getByTestId('table-stacked')
    expect(stacked.className).toContain('sm:hidden')
    const cards = within(stacked).getAllByRole('listitem')
    expect(cards).toHaveLength(ROWS.length)
    const first = cards[0]
    const terms = Array.from(first.querySelectorAll('dt')).map((e) => e.textContent)
    const defs = Array.from(first.querySelectorAll('dd')).map((e) => e.textContent)
    expect(terms).toEqual(COLUMNS)
    expect(defs).toEqual(ROWS[0])
    expect(stacked.className).not.toContain('overflow-x')
  })

  it('keeps the real table from sm up, in a labelled focusable region', () => {
    render(<TableBlock title="Be on time" columns={COLUMNS} rows={ROWS} />)
    const region = screen.getByRole('region', { name: 'Be on time' })
    expect(region.className).toContain('hidden')
    expect(region.className).toContain('sm:block')
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(within(region).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(COLUMNS)
  })
})

describe('CalloutBlock', () => {
  it.each([
    ['info', 'Note:'],
    ['warning', 'Warning:'],
    ['danger', 'Important:'],
  ] as const)('%s carries an sr-only "%s" prefix and an aria-hidden icon', (tone, prefix) => {
    render(<CalloutBlock tone={tone} title="Heads up" text="Body" />)
    const note = screen.getByRole('note')
    const sr = note.querySelector('.sr-only')!
    expect(sr.textContent?.trim()).toBe(prefix)
    expect(note.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(note.className).toContain('text-base')
  })
})

describe('RulesBlock consequence tag', () => {
  it('sits on its own line on phones', () => {
    render(<RulesBlock items={[{ text: 'Be early', consequence: 'AWOL' }]} />)
    const tag = screen.getByTestId('rule-consequence')
    expect(tag.className).toContain('block')
    expect(tag.className).toContain('w-fit')
  })
})

describe('BlockTitle', () => {
  it('is an h2, because the page title is the h1', () => {
    render(<BlockTitle title="Steps" />)
    expect(screen.getByRole('heading', { level: 2, name: 'Steps' })).toBeTruthy()
  })
})
