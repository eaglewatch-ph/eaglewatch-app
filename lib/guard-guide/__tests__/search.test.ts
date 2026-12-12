import { describe, expect, it } from 'vitest'
import { matchSections, normalizeForSearch, sectionSearchText, type SearchItem } from '../search'
import { SECTIONS, getSections, type Block, type Section } from '../guard-guide'
import type { GuideViewer } from '../app-links'
import { CONTACTS } from '../contacts'

const GUARD: GuideViewer = { roles: ['guard'], previewGuard: false }
const SUPERVISOR: GuideViewer = { roles: ['supervisor'], previewGuard: false }
type AppLink = Extract<Block, { type: 'appLink' }>
const appLinks = (s: Section) => s.blocks.filter((b): b is AppLink => b.type === 'appLink')

const item = (id: string, title: string, summary: string, body: string): SearchItem => ({
  id,
  title,
  summary,
  text: `${title}\n${summary}\n${body}`,
})

const ITEMS = [
  item('a', 'Day-off', 'Your rest day', 'Ask Post Deployment before you swap. Résumé of Señor leaves.'),
  item('b', 'Sound-off', 'Report on arrival', 'Text the five W\'s to the supervisor within minutes.'),
  item('c', 'Contacts', 'Who to call', 'Discipline handles AWOL cases and the leave of absence.'),
]

describe('normalizeForSearch', () => {
  it('folds case, accents, hyphens and apostrophes', () => {
    expect(normalizeForSearch("Día-Off  W's")).toBe('diaoff ws')
  })
})

describe('matchSections', () => {
  const ids = (q: string) => matchSections(q, ITEMS).map((h) => h.id)

  it('a blank query matches everything, in order, with no snippets', () => {
    expect(matchSections('   ', ITEMS)).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  })

  it('ignores case and accents', () => {
    expect(ids('AWOL')).toEqual(['c'])
    expect(ids('resume')).toEqual(['a'])
    expect(ids('SENOR')).toEqual(['a'])
  })

  it('needs every word (AND), anywhere in the section', () => {
    expect(ids('discipline leave')).toEqual(['c'])
    expect(ids('discipline swap')).toEqual([])
  })

  it('treats "dayoff", "day off" and "day-off" alike', () => {
    expect(ids('dayoff')).toEqual(['a'])
    expect(ids('day-off')).toEqual(['a'])
    expect(ids('day off')).toEqual(['a'])
    expect(ids("W's")).toEqual(['b'])
  })

  it('returns hits in the original order', () => {
    expect(ids('o')).toEqual(['a', 'b', 'c'])
  })

  it('gives no snippet for a title or summary hit, a short one for a body-only hit', () => {
    expect(matchSections('day-off', ITEMS)).toEqual([{ id: 'a' }])
    expect(matchSections('rest', ITEMS)).toEqual([{ id: 'a' }])
    const [hit] = matchSections('swap', ITEMS)
    expect(hit.id).toBe('a')
    expect(hit.snippet).toContain('swap')
    expect(hit.snippet!.length).toBeLessThanOrEqual(90)
  })

  it('shows the body, not the heading, when the word is in both', () => {
    const it2 = item('x', 'Leave', 'About leave', 'Filing a leave early keeps you safe.')
    expect(matchSections('leave early', [it2])[0].snippet).toContain('early')
  })

  it('cuts a long body to at most 90 characters with ellipses', () => {
    const long = `${'lorem ipsum dolor '.repeat(20)}needle ${'sit amet consectetur '.repeat(20)}`
    const [hit] = matchSections('needle', [item('l', 'T', 'S', long)])
    expect(hit.snippet!.length).toBeLessThanOrEqual(90)
    expect(hit.snippet!.startsWith('…')).toBe(true)
    expect(hit.snippet!.endsWith('…')).toBe(true)
    expect(hit.snippet).toContain('needle')
  })
})

describe('sectionSearchText', () => {
  it('flattens every kind of block text of the real content', () => {
    const find = (type: string) => SECTIONS.find((s) => s.blocks.some((b) => b.type === type))!
    for (const type of ['text', 'callout', 'rules', 'steps', 'checklist', 'table', 'template', 'contacts', 'topicLink', 'quote']) {
      const s = find(type) as Section
      const block = s.blocks.find((b) => b.type === type)!
      const text = sectionSearchText(s, GUARD, CONTACTS)
      expect(text.startsWith(`${s.title}\n${s.summary}\n`)).toBe(true)
      if (block.type === 'text' || block.type === 'quote') expect(text).toContain(block.text)
      if (block.type === 'callout') expect(text).toContain(block.text)
      if (block.type === 'rules') {
        expect(text).toContain(block.items[0].text)
        const withConsequence = block.items.find((r) => r.consequence)
        if (withConsequence) expect(text).toContain(withConsequence.consequence!)
      }
      if (block.type === 'steps') expect(text).toContain(block.items[0].text ?? block.items[0].title)
      if (block.type === 'checklist') expect(text).toContain(block.items[0])
      if (block.type === 'table') expect(text).toContain(block.rows[0][0])
      if (block.type === 'template') {
        expect(text).toContain(block.template.title)
        expect(text).toContain(block.template.body)
      }
      if (block.type === 'topicLink') expect(text).toContain(block.label)
    }
  })

  it('includes contact names', () => {
    const s = SECTIONS.find((x) => x.id === 'contacts')!
    expect(sectionSearchText(s, GUARD, CONTACTS)).toContain('Post Deployment')
  })

  it('includes the label and note of an in-app link the viewer can see', () => {
    const s = SECTIONS.find((x) => appLinks(x as Section).some((b) => b.for === 'supervisor'))! as Section
    const b = appLinks(s).find((x) => x.for === 'supervisor')!
    const text = sectionSearchText(s, SUPERVISOR, CONTACTS)
    expect(text).toContain(b.label)
    if (b.note) expect(text).toContain(b.note)
    const g = SECTIONS.find((x) => appLinks(x as Section).some((l) => l.for === 'guard'))! as Section
    const gl = appLinks(g).find((x) => x.for === 'guard')!
    expect(sectionSearchText(g, GUARD, CONTACTS)).toContain(gl.label)
  })

  it('leaves out in-app links the viewer cannot see (no supervisor button text in a guard search)', () => {
    const guardSections = getSections('guard')
    const hidden = guardSections.flatMap((s) => appLinks(s).filter((l) => l.for === 'supervisor'))
    expect(hidden.length).toBeGreaterThan(0)
    const guardTexts = guardSections.map((s) => sectionSearchText(s, GUARD, CONTACTS)).join('\n')
    for (const l of hidden) {
      expect(guardTexts).not.toContain(l.label)
      if (l.note) expect(guardTexts).not.toContain(l.note)
    }
    // the same topics do show those links to a supervisor viewer, and an unknown viewer sees none
    const supTexts = guardSections.map((s) => sectionSearchText(s, SUPERVISOR, CONTACTS)).join('\n')
    for (const l of hidden) expect(supTexts).toContain(l.label)
    const noViewer = guardSections.map((s) => sectionSearchText(s, undefined, CONTACTS)).join('\n')
    for (const l of hidden) expect(noViewer).not.toContain(l.label)
  })

  it('picks up the label of a block type added later', () => {
    const s = { id: 'x', audience: 'guard', title: 'T', icon: 'Clock', summary: 'S', blocks: [{ type: 'futureBlock', label: 'Open Sound-off' }] }
    expect(sectionSearchText(s as unknown as Section, GUARD, CONTACTS)).toContain('Open Sound-off')
  })

  it('a guard-only section list carries no supervisor text', () => {
    const supOnly = SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => s.title)
    const guardTexts = getSections('guard').map((s) => sectionSearchText(s, GUARD, CONTACTS)).join('\n')
    for (const t of supOnly) expect(guardTexts).not.toContain(t)
    const items = getSections('guard').map((s) => ({ id: s.id, title: s.title, summary: s.summary, text: sectionSearchText(s, GUARD, CONTACTS) }))
    // Title plus summary: every word has to match, so a supervisor topic cannot be found by words the guard topics share.
    const supOnlyQueries = SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => `${s.title} ${s.summary}`)
    for (const q of supOnlyQueries) expect(matchSections(q, items)).toEqual([])
    const supTemplateTitles = SECTIONS.filter((s) => s.audience === 'supervisor').flatMap((s) =>
      (s.blocks as readonly Block[]).flatMap((b) => (b.type === 'template' ? [b.template.title] : [])),
    )
    for (const t of supTemplateTitles) expect(guardTexts).not.toContain(t)
  })
})

describe('templateTitles / topicsWithTemplates', () => {
  it('lists the template titles of a section in order, none for a section without one', async () => {
    const { templateTitles } = await import('../search')
    const withTemplates = SECTIONS.find((s) => s.blocks.some((b) => b.type === 'template'))!
    const expected = withTemplates.blocks.flatMap((b) => (b.type === 'template' ? [b.template.title] : []))
    expect(templateTitles(withTemplates)).toEqual(expected)
    const without = SECTIONS.find((s) => !s.blocks.some((b) => b.type === 'template'))!
    expect(templateTitles(without)).toEqual([])
  })

  it('keeps only items with a template, in order', async () => {
    const { topicsWithTemplates } = await import('../search')
    const items = [{ id: 'a', templates: ['X'] }, { id: 'b', templates: [] }, { id: 'c' }, { id: 'd', templates: ['Y', 'Z'] }]
    expect(topicsWithTemplates(items).map((i) => i.id)).toEqual(['a', 'd'])
  })
})
