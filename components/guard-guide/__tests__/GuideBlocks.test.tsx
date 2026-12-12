import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CONTACTS, GUIDE_VERSION, SECTIONS, getSections, type Block } from '@/lib/guard-guide/guard-guide'
import { guideAudience } from '@/lib/guard-guide/audience'
import { formatPH, type GuardProfile } from '@/lib/guard-guide/template-engine'
import { GuideBlocks, checklistStorageKey } from '../GuideBlocks'

const PROFILE: GuardProfile = { fullName: 'Test Guard One', surname: 'Guard', detachment: 'Test Site' }

/** Every block of the real guide content, widened to the public Block type. */
const ALL_BLOCKS: readonly Block[] = SECTIONS.flatMap((s) => [...(s.blocks as readonly Block[])])

/** First real block of a type, from the real guide content. */
function realBlock<T extends Block['type']>(type: T): Extract<Block, { type: T }> {
  const b = ALL_BLOCKS.find((x) => x.type === type)
  if (!b) throw new Error(`no ${type} block in the guide`)
  return b as Extract<Block, { type: T }>
}

/** The ids of the viewer's own topic list, as the pages compute them (a guard has no supervisor ids). */
function topicIdsFor(viewer?: { roles: string[]; previewGuard: boolean; supervisorPosition?: boolean }): string[] {
  const audience = viewer?.previewGuard ? 'guard' : guideAudience(viewer?.roles, viewer?.supervisorPosition)
  return getSections(audience).map((s) => s.id)
}

function renderBlocks(blocks: readonly Block[], sectionId = 'test-section') {
  return render(<GuideBlocks sectionId={sectionId} blocks={blocks} profile={PROFILE} guideVersion={GUIDE_VERSION} topicIds={topicIdsFor()} directory={CONTACTS} />)
}

beforeEach(() => window.localStorage.clear())
afterEach(() => cleanup())

describe('GuideBlocks: one component per block type, from real content', () => {
  it('text renders as stored', () => {
    const b = realBlock('text')
    renderBlocks([b])
    expect(screen.getByText(b.text)).toBeTruthy()
  })

  it('callout shows its tone, optional title and text', () => {
    const b = ALL_BLOCKS.find((x) => x.type === 'callout' && x.title) as Extract<Block, { type: 'callout' }>
    renderBlocks([b])
    const note = screen.getByRole('note')
    expect(note.getAttribute('data-tone')).toBe(b.tone)
    expect(within(note).getByText(b.title!)).toBeTruthy()
    expect(within(note).getByText(b.text)).toBeTruthy()
  })

  it('rules shows the consequence as a tag and numbers the list when asked', () => {
    const withConsequence = ALL_BLOCKS.find(
      (x) => x.type === 'rules' && x.items.some((r) => r.consequence),
    ) as Extract<Block, { type: 'rules' }>
    const { container } = renderBlocks([withConsequence])
    const tag = screen.getAllByTestId('rule-consequence')[0]
    expect(tag.textContent).toBe(withConsequence.items.find((r) => r.consequence)!.consequence)
    expect(container.querySelector('ul')).not.toBeNull()
    cleanup()

    const numbered = ALL_BLOCKS.find((x) => x.type === 'rules' && x.numbered) as Extract<
      Block,
      { type: 'rules' }
    >
    const second = renderBlocks([numbered])
    expect(second.container.querySelector('ol')).not.toBeNull()
    // examples render too
    const example = numbered.items.find((r) => r.example)!.example!
    expect(screen.getAllByText(example).length).toBeGreaterThan(0)
  })

  it('steps renders every step title and text in order', () => {
    const b = realBlock('steps')
    renderBlocks([b])
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(b.items.length)
    b.items.forEach((s, i) => {
      expect(within(items[i]).getByText(s.title)).toBeTruthy()
      if (s.text) expect(within(items[i]).getByText(s.text)).toBeTruthy()
    })
  })

  it('table renders headers and cells inside its own scroll box', () => {
    const b = realBlock('table')
    renderBlocks([b])
    for (const c of b.columns) expect(screen.getByRole('columnheader', { name: c })).toBeTruthy()
    // the cell is also in the phone-sized stacked list, hence getAllByText
    expect(screen.getAllByText(b.rows[0][0]).length).toBeGreaterThan(0)
    const scroll = screen.getByTestId('table-scroll')
    expect(scroll.className).toContain('overflow-x-auto')
    expect(scroll.className).toContain('max-w-full')
    expect(scroll.contains(screen.getByRole('table'))).toBe(true)
    // long cells wrap inside the column instead of pushing the last column (Penalty) off-screen on a desktop
    expect(screen.getByRole('table').className).not.toContain('min-w-max')
    for (const cell of screen.getAllByRole('cell')) expect(cell.className).toContain('min-w-32')
  })

  it('quote carries its language', () => {
    const b = realBlock('quote')
    renderBlocks([b])
    const q = screen.getByText(b.text)
    expect(q.tagName).toBe('BLOCKQUOTE')
    expect(q.getAttribute('lang')).toBe(b.lang)
  })

  it('link opens a new tab with noopener noreferrer (no external link in the guide now, so a synthetic one)', () => {
    const b: Extract<Block, { type: 'link' }> = { type: 'link', label: 'Sample external page', href: 'https://example.com/form' }
    renderBlocks([b])
    const a = screen.getByRole('link', { name: b.label })
    expect(a.getAttribute('href')).toBe(b.href)
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('template block renders a TemplateCard', () => {
    const b = realBlock('template')
    renderBlocks([b])
    expect(screen.getByRole('heading', { name: b.template.title })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy template' })).toBeTruthy()
  })
})

describe('contacts block', () => {
  it('gives each phone a tel: and a plain sms: link (no empty ?body=, older iOS mishandles it) with the formatted number', () => {
    const b = realBlock('contacts')
    renderBlocks([b])
    for (const id of b.ids) {
      const c = CONTACTS.find((x) => x.id === id)!
      for (const p of c.phones) {
        const shown = formatPH(p.e164)
        expect(screen.getByText(shown, { exact: false })).toBeTruthy()
        expect(screen.getByRole('link', { name: `Call ${c.name} ${shown}` }).getAttribute('href')).toBe(`tel:${p.e164}`)
        if ('shortCode' in p && p.shortCode) {
          expect(screen.queryByRole('link', { name: `Text ${c.name} ${shown}` })).toBeNull()
          continue
        }
        expect(screen.getByRole('link', { name: `Text ${c.name} ${shown}` }).getAttribute('href')).toBe(
          `sms:${p.e164}`,
        )
      }
    }
  })

  it('every directory entry renders without throwing', () => {
    renderBlocks([{ type: 'contacts', ids: CONTACTS.map((c) => c.id) }])
    expect(screen.getAllByRole('link', { name: /^Call / })).toHaveLength(CONTACTS.reduce((n, c) => n + c.phones.length, 0))
  })

  it('shows the number the saved copy was saved with, not the bundled directory\'s (a stale number after the env changed)', () => {
    const real = CONTACTS.find((c) => c.group === 'department')!
    const saved = { ...real, phones: [{ display: '0900 111 2222', e164: '+639001112222' }] }
    render(
      <GuideBlocks
        sectionId="s"
        blocks={[{ type: 'contacts', ids: [real.id] }]}
        profile={PROFILE}
        guideVersion={GUIDE_VERSION}
        topicIds={[]}
        directory={[saved]}
      />,
    )
    expect(screen.getByRole('link', { name: `Call ${saved.name} 0900 111 2222` }).getAttribute('href')).toBe('tel:+639001112222')
    expect(screen.queryByRole('link', { name: `Call ${real.name} ${formatPH(real.phones[0].e164)}` })).toBeNull()
  })

  it('shows 911 and 143 as tap-to-call only: tel:911 / tel:143, no Text button', () => {
    renderBlocks([{ type: 'contacts', ids: ['emergency-911', 'red-cross-143'] }])
    expect(screen.getByRole('link', { name: 'Call Emergency 911' }).getAttribute('href')).toBe('tel:911')
    expect(screen.getByRole('link', { name: 'Call Philippine Red Cross 143' }).getAttribute('href')).toBe('tel:143')
    expect(screen.queryByRole('link', { name: /^Text / })).toBeNull()
    expect(screen.getByText('Police, fire, ambulance, nationwide')).toBeTruthy()
  })
})

describe('checklist block (no real checklist in the guide yet, so synthetic items)', () => {
  const block: Block = { type: 'checklist', title: 'Sample list', items: ['First thing', 'Second thing'] }
  // No viewerId is passed by renderBlocks, so the ticks live under the `anon` owner.
  const key = checklistStorageKey(GUIDE_VERSION, undefined, 'test-section', 0)

  it('namespaces the key by account, section, block and guide version (A\'s ticks never show for B on a shared phone)', () => {
    expect(checklistStorageKey('2026-01-02', 'user-a', 'contacts', 3)).toBe('guard-guide:2026-01-02:user-a:contacts:3')
    expect(checklistStorageKey('2026-01-02', 'user-b', 'contacts', 3)).not.toBe(checklistStorageKey('2026-01-02', 'user-a', 'contacts', 3))
    expect(checklistStorageKey(GUIDE_VERSION, undefined, 'other', 0)).not.toBe(key)
    expect(checklistStorageKey(GUIDE_VERSION, undefined, 'test-section', 1)).not.toBe(key)
    expect(checklistStorageKey('2026-01-03', undefined, 'test-section', 0)).not.toBe(key)
  })

  it('a tick is saved per device and restored on the next visit', async () => {
    const user = userEvent.setup()
    const first = renderBlocks([block])
    await user.click(screen.getByRole('checkbox', { name: 'Second thing' }))
    expect(window.localStorage.getItem(key)).toBe('[1]')
    first.unmount()

    renderBlocks([block])
    expect((await screen.findByRole('checkbox', { name: 'Second thing' })) as HTMLInputElement).toHaveProperty('checked', true)
    expect((screen.getByRole('checkbox', { name: 'First thing' }) as HTMLInputElement).checked).toBe(false)

    await user.click(screen.getByRole('checkbox', { name: 'Second thing' }))
    expect(window.localStorage.getItem(key)).toBe('[]')
  })

  it('ignores a corrupt or out-of-range saved value', async () => {
    window.localStorage.setItem(key, '[0,9,"x"]')
    renderBlocks([block])
    expect(((await screen.findByRole('checkbox', { name: 'First thing' })) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: 'Second thing' }) as HTMLInputElement).checked).toBe(false)
    cleanup()
    window.localStorage.setItem(key, '{not json')
    renderBlocks([block])
    expect((screen.getByRole('checkbox', { name: 'First thing' }) as HTMLInputElement).checked).toBe(false)
  })

  it('persists only tick positions, nothing else', async () => {
    const user = userEvent.setup()
    renderBlocks([block])
    await user.click(screen.getByRole('checkbox', { name: 'First thing' }))
    expect(window.localStorage.length).toBe(1)
  })
})

describe('whole real sections', () => {
  it.each(SECTIONS.map((s) => [s.id, s] as const))('%s renders without throwing', (_id, section) => {
    // An admin sees every in-app link too, so each block (appLinks included) renders one element.
    const { container } = render(
      <GuideBlocks
        sectionId={section.id}
        blocks={section.blocks}
        profile={PROFILE}
        viewer={{ roles: ['admin'], previewGuard: false }}
        guideVersion={GUIDE_VERSION}
        topicIds={topicIdsFor({ roles: ['admin'], previewGuard: false })}
      />,
    )
    expect(container.firstElementChild?.children).toHaveLength(section.blocks.length)
  })

  it('a section with a template shows its template card', () => {
    const section = SECTIONS.find((s) => s.blocks.some((b) => b.type === 'template'))!
    renderBlocks(section.blocks, section.id)
    const tpl = section.blocks.find((b) => b.type === 'template') as Extract<Block, { type: 'template' }>
    expect(screen.getByRole('heading', { name: tpl.template.title })).toBeTruthy()
  })

  it('typing into a template form reaches no storage and no network', async () => {
    const user = userEvent.setup()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    renderBlocks([realBlock('template')])
    await user.click(screen.getByRole('tab', { name: 'Fill in and send' }))
    const field = screen.getAllByRole('textbox')[0]
    await user.type(field, 'typed-secret-value')
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})

describe('appLink block', () => {
  const guardLink = ALL_BLOCKS.find((b) => b.type === 'appLink' && b.for === 'guard') as Extract<Block, { type: 'appLink' }>
  const supLink = ALL_BLOCKS.find((b) => b.type === 'appLink' && b.for === 'supervisor') as Extract<Block, { type: 'appLink' }>
  const renderWith = (block: Block, viewer?: { roles: string[]; previewGuard: boolean; supervisorPosition?: boolean }) =>
    render(
      <GuideBlocks
        sectionId="test-section"
        blocks={[block]}
        profile={PROFILE}
        viewer={viewer}
        guideVersion={GUIDE_VERSION}
        topicIds={topicIdsFor(viewer)}
      />,
    )

  it('real content has both kinds', () => {
    expect(guardLink).toBeTruthy()
    expect(supLink).toBeTruthy()
  })

  it('renders nothing without a viewer (fails closed)', () => {
    renderWith(guardLink)
    expect(screen.queryByTestId('guide-app-link')).toBeNull()
  })

  it('shows a guard link to a guard: same-tab internal link, label and note, no audience tag', () => {
    renderWith(guardLink, { roles: ['guard'], previewGuard: false })
    const a = screen.getByTestId('guide-app-link')
    expect(a.getAttribute('href')).toBe(guardLink.href)
    expect(a.getAttribute('target')).toBeNull()
    expect(within(a).getByText(guardLink.label)).toBeTruthy()
    if (guardLink.note) expect(within(a).getByText(guardLink.note)).toBeTruthy()
    expect(within(a).queryByText('Guards')).toBeNull()
    expect(within(a).queryByText('Supervisors')).toBeNull()
  })

  it('marks a guard link "Guards" for an admin, who is not a guard', () => {
    renderWith(guardLink, { roles: ['admin'], previewGuard: false })
    expect(within(screen.getByTestId('guide-app-link')).getByText('Guards')).toBeTruthy()
  })

  it('shows a supervisor link, tagged "Supervisors", to a supervisor and to an admin', () => {
    renderWith(supLink, { roles: ['guard', 'supervisor'], previewGuard: false })
    expect(within(screen.getByTestId('guide-app-link')).getByText('Supervisors')).toBeTruthy()
    cleanup()
    renderWith(supLink, { roles: ['admin'], previewGuard: false })
    expect(screen.getByTestId('guide-app-link')).toBeTruthy()
  })

  it('hides a supervisor link from a guard-role SIC (supervisor position): in-app links stay role-based', () => {
    renderWith(supLink, { roles: ['guard'], previewGuard: false, supervisorPosition: true })
    expect(screen.queryByTestId('guide-app-link')).toBeNull()
  })

  it('shows a guard-role SIC a muted "ask your Supervisor" line in place of the hidden supervisor link', () => {
    renderWith(supLink, { roles: ['guard'], previewGuard: false, supervisorPosition: true })
    expect(screen.getByTestId('guide-app-link-fallback').textContent).toBe(
      `Ask your Supervisor to file this in EagleWatch: ${supLink.label}.`,
    )
  })

  it('shows no hint to a guard, an admin previewing as a guard, or without a viewer', () => {
    renderWith(supLink, { roles: ['guard'], previewGuard: false })
    expect(screen.queryByTestId('guide-app-link-fallback')).toBeNull()
    cleanup()
    renderWith(supLink, { roles: ['admin'], previewGuard: true, supervisorPosition: true })
    expect(screen.queryByTestId('guide-app-link-fallback')).toBeNull()
    cleanup()
    renderWith(supLink)
    expect(screen.queryByTestId('guide-app-link-fallback')).toBeNull()
  })

  it('shows a SIC no hint for a guard link they can open, nor a second line beside a supervisor who can', () => {
    renderWith(guardLink, { roles: ['guard'], previewGuard: false, supervisorPosition: true })
    expect(screen.queryByTestId('guide-app-link-fallback')).toBeNull()
    cleanup()
    renderWith(supLink, { roles: ['guard', 'supervisor'], previewGuard: false, supervisorPosition: true })
    expect(screen.queryByTestId('guide-app-link-fallback')).toBeNull()
    expect(screen.getByTestId('guide-app-link')).toBeTruthy()
  })

  it('hides a supervisor link from a guard and from an admin previewing as a guard', () => {
    renderWith(supLink, { roles: ['guard'], previewGuard: false })
    expect(screen.queryByTestId('guide-app-link')).toBeNull()
    cleanup()
    renderWith(supLink, { roles: ['admin'], previewGuard: true })
    expect(screen.queryByTestId('guide-app-link')).toBeNull()
  })
})

describe('topicLink block', () => {
  const toGuardTopic: Block = { type: 'topicLink', sectionId: 'contacts', label: 'See Contacts' }
  const toSupervisorTopic: Block = { type: 'topicLink', sectionId: 'sup-beyond-12', label: 'Beyond 12 Hours Report' }
  const renderWith = (block: Block, viewer?: { roles: string[]; previewGuard: boolean; supervisorPosition?: boolean }) =>
    render(
      <GuideBlocks
        sectionId="test-section"
        blocks={[block]}
        profile={PROFILE}
        viewer={viewer}
        guideVersion={GUIDE_VERSION}
        topicIds={topicIdsFor(viewer)}
      />,
    )

  it('shows a supervisor topic to a guard-role SIC (supervisor position) but not to a plain guard', () => {
    renderWith(toSupervisorTopic, { roles: ['guard'], previewGuard: false, supervisorPosition: true })
    expect(screen.getByTestId('guide-topic-link')).toBeTruthy()
    cleanup()
    renderWith(toSupervisorTopic, { roles: ['guard'], previewGuard: false, supervisorPosition: false })
    expect(screen.queryByTestId('guide-topic-link')).toBeNull()
  })

  it('renders nothing for a topic id outside topicIds (a guard never links to a supervisor topic), and honours topicHref', () => {
    const base = { sectionId: 'test-section', profile: PROFILE, guideVersion: GUIDE_VERSION }
    render(<GuideBlocks {...base} blocks={[toSupervisorTopic]} topicIds={['contacts']} />)
    expect(screen.queryByTestId('guide-topic-link')).toBeNull()
    cleanup()
    render(<GuideBlocks {...base} blocks={[toSupervisorTopic]} topicIds={['sup-beyond-12']} topicHref={(id) => '#' + id} />)
    expect(screen.getByRole('link', { name: 'Beyond 12 Hours Report' }).getAttribute('href')).toBe('#sup-beyond-12')
  })

  it('real content uses it', () => {
    expect(ALL_BLOCKS.some((b) => b.type === 'topicLink')).toBe(true)
  })

  it('is a same-tab link to the topic, with no external attributes', () => {
    renderWith(toGuardTopic, { roles: ['guard'], previewGuard: false })
    const a = screen.getByRole('link', { name: 'See Contacts' })
    expect(a.getAttribute('href')).toBe('/dashboard/reports/guard/guide/contacts')
    expect(a.getAttribute('target')).toBeNull()
  })

  it('keeps the admin preview query so "view as guard" sticks', () => {
    renderWith(toGuardTopic, { roles: ['admin'], previewGuard: true })
    expect(screen.getByRole('link', { name: 'See Contacts' }).getAttribute('href')).toBe(
      '/dashboard/reports/guard/guide/contacts?audience=guard',
    )
  })

  it('shows a supervisor topic to a supervisor and to an admin, not the preview query', () => {
    renderWith(toSupervisorTopic, { roles: ['guard', 'supervisor'], previewGuard: false })
    expect(screen.getByRole('link', { name: 'Beyond 12 Hours Report' }).getAttribute('href')).toBe(
      '/dashboard/reports/guard/guide/sup-beyond-12',
    )
    cleanup()
    renderWith(toSupervisorTopic, { roles: ['admin'], previewGuard: false })
    expect(screen.getByTestId('guide-topic-link')).toBeTruthy()
  })

  it('renders nothing when the viewer cannot open the target: a guard, an admin previewing as a guard, or no viewer', () => {
    renderWith(toSupervisorTopic, { roles: ['guard'], previewGuard: false })
    expect(screen.queryByTestId('guide-topic-link')).toBeNull()
    cleanup()
    renderWith(toSupervisorTopic, { roles: ['admin'], previewGuard: true })
    expect(screen.queryByTestId('guide-topic-link')).toBeNull()
    cleanup()
    renderWith(toSupervisorTopic)
    expect(screen.queryByTestId('guide-topic-link')).toBeNull()
    cleanup()
    // a guard topic still shows without a viewer (no viewer reads as a guard)
    renderWith(toGuardTopic)
    expect(screen.getByTestId('guide-topic-link')).toBeTruthy()
  })
})
