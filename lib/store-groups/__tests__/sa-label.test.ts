import { describe, it, expect } from 'vitest'
import { buildRawLabels, saLabelFor } from '../sa-label'

const raw = buildRawLabels([
  { sa_key: 'raw:dee lim', sa_name_raw: '  Dee Lim ' },
  { sa_key: 'raw:dee lim', sa_name_raw: 'dee lim' },   // same key, later spelling: the first one wins
  { sa_key: 'e1', sa_name_raw: 'ignored: not a raw key' },
])
const names = new Map([['e1', 'Ana Reyes']])

describe('saLabelFor', () => {
  it('junction key → employee name, or Unknown SA', () => {
    expect(saLabelFor('e1', raw, names, 'No SA Assigned')).toBe('Ana Reyes')
    expect(saLabelFor('e9', raw, names, 'No SA Assigned')).toBe('Unknown SA')
  })
  it('raw key → the first typed label (original case), falling back to the key text', () => {
    expect(saLabelFor('raw:dee lim', raw, names, 'x')).toBe('Dee Lim')
    expect(saLabelFor('raw:zed', raw, names, 'x')).toBe('zed')
  })
  it('unassigned → the page\'s own wording', () => {
    expect(saLabelFor('unassigned', raw, names, 'Unassigned')).toBe('Unassigned')
  })
})
