// Content rules for the guide text itself (owner decisions 2026-11-12 and the Fable / Codex review fixes).
import { describe, expect, it } from 'vitest'
import { quickFileHref } from '@/lib/quick-file/deep-link'
import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'
import { GUIDE_CHANGES, GUIDE_VERSION, SECTIONS, getLatestGuideChange, getSections, telHref, type Block, type Section, type Template } from '../guard-guide'
import { parseTemplate, renderFilled, resolveRecipient } from '../template-engine'
import { CONTACTS, contactFirstName, type Contact } from '../contacts'

const ALL: readonly Section[] = SECTIONS
const blocksOf = (s: Section): readonly Block[] => s.blocks
const section = (id: string): Section => {
  const s = ALL.find((x) => x.id === id)
  if (!s) throw new Error(`no section ${id}`)
  return s
}
const templates: Template[] = ALL.flatMap((s) => blocksOf(s)).flatMap((b) => (b.type === 'template' ? [b.template] : []))
const template = (id: string): Template => {
  const t = templates.find((x) => x.id === id)
  if (!t) throw new Error(`no template ${id}`)
  return t
}
/** The guard items of one dated GUIDE_CHANGES entry (the newest entry moves on with every content change). */
const guardChangeItems = (version: string) => (GUIDE_CHANGES.find((c) => c.version === version)?.items ?? []).filter((i) => i.audience === 'guard')
const appLinks = (s: Section) => blocksOf(s).flatMap((b) => (b.type === 'appLink' ? [b] : []))

/** Every string a reader sees in a section, templates left out (their bodies are checked on their own). */
function readerText(s: Section): string[] {
  const out: string[] = [s.title, s.summary]
  for (const b of blocksOf(s)) {
    switch (b.type) {
      case 'text': out.push(b.text); break
      case 'callout': out.push(...(b.title ? [b.title] : []), b.text); break
      case 'rules': out.push(...(b.title ? [b.title] : []), ...b.items.flatMap((r) => [r.text, ...(r.consequence ? [r.consequence] : [])])); break
      case 'steps': out.push(...(b.title ? [b.title] : []), ...b.items.flatMap((i) => [i.title, ...(i.text ? [i.text] : [])])); break
      case 'checklist': out.push(...(b.title ? [b.title] : []), ...b.items); break
      case 'table': out.push(...(b.title ? [b.title] : []), ...b.rows.flat()); break
      case 'appLink': out.push(b.label, ...(b.note ? [b.note] : [])); break
      case 'topicLink': out.push(b.label); break
      default: break
    }
  }
  return out
}

describe('security licence guidance (licence notices PR)', () => {
  const block = (s: Section, type: string, title?: string) => blocksOf(s).find((b) => b.type === type && (title === undefined || ('title' in b && b.title === title)))

  it('uniform-documents has the "When your security licence expires" rules, in order, the My Documents link and the training officer contact', () => {
    const s = section('uniform-documents')
    const rules = block(s, 'rules', 'When your security licence expires') as Extract<Block, { type: 'rules' }>
    expect(rules.items.map((i) => i.text)).toEqual([
      'You get a reminder 30 days before your licence expires. Renew it before then.',
      'With an expired licence you cannot continue duty until the licence is processed (offense A16: Duty with an expired license).',
      'Call the Training Officer for help with the renewal.',
      'Renewed? Send a photo of the renewed licence in My Documents, and give the hard copy of the LESP documents to the office. The office keeps it.',
    ])
    expect(appLinks(s)).toContainEqual({ type: 'appLink', for: 'guard', label: 'Open My Documents', href: '/dashboard/documents' })
    expect(blocksOf(s)).toContainEqual({ type: 'contacts', ids: ['training-officer', 'materials'] })
    expect(readerText(s).join('\n')).not.toMatch(/LESC/)
  })

  it('the Contacts topic Departments list holds the training officer exactly once', () => {
    const ids = section('contacts').blocks.flatMap((b) => (b.type === 'contacts' ? b.ids : []))
    expect(ids.filter((i) => i === 'training-officer')).toHaveLength(1)
  })

  it('sup-licences: a supervisor topic with the weekly line-up, the in-between notice, the heads-up, the Licences list link, Notify now and the contact', () => {
    const s = section('sup-licences')
    expect(s.audience).toBe('supervisor')
    expect(s.title).toBe('Expired Security Licences')
    const text = readerText(s).join('\n')
    expect(text).toContain("a short notice when a guard's licence newly expires in between")
    expect(text).toContain('Every week')
    expect(text).toContain('30 days before')
    expect(text).toContain('off duty')
    expect(text).toContain('File renewed licence photo')
    expect(text).toContain('Notify now')
    expect(text).toContain('not more than once a day')
    // F5b: the "No licence date" window, and that the supervisor files the photo while HR enters the date.
    expect(text).toContain('No licence date')
    expect(text).toContain('HR enters the date')
    expect(text).not.toMatch(/LESC/)
    expect(appLinks(s)).toContainEqual(expect.objectContaining({ for: 'supervisor', href: '/dashboard/supervisors-portal/expiring-files?tab=licences' }))
    const contactIds = s.blocks.flatMap((b) => (b.type === 'contacts' ? b.ids : []))
    expect(contactIds).toContain('training-officer')
  })

  it('the licences changes entry (2026-11-15) announces both topics, at most 5 per audience', () => {
    const entry = GUIDE_CHANGES.find((c) => c.version === '2026-11-15')!
    expect(entry.items).toContainEqual({ audience: 'guard', sectionId: 'uniform-documents', text: "New: what to do when your security licence expires, and the Training Officer's number." })
    expect(entry.items).toContainEqual({ audience: 'supervisor', sectionId: 'sup-licences', text: 'New topic: Expired Security Licences — weekly line-up, Notify now, filing a renewed licence photo.' })
    for (const a of ['guard', 'supervisor'] as const) expect(entry.items.filter((i) => i.audience === a).length).toBeLessThanOrEqual(5)
  })
})

describe('guide version and order', () => {
  it('is bumped for this content change', () => {
    expect(GUIDE_VERSION).toBe('2026-11-17')
  })

  it('the Beyond-12 form line is in its own version, so readers who dismissed 2026-11-15 still see it', () => {
    const live = GUIDE_CHANGES.find((c) => c.version === '2026-11-15')!
    expect(live.items.some((i) => i.sectionId === 'sup-beyond-12')).toBe(false)
    const entry = GUIDE_CHANGES[0]
    expect(entry.version).toBe(GUIDE_VERSION)
    expect(entry.items).toContainEqual({ audience: 'supervisor', sectionId: 'sup-beyond-12', text: 'File the Beyond 12 hours report in EagleWatch: save it as Initial, then Final, and copy the text to send.' })
  })

  it('lists the guard topics in the order of a guard\'s day, and the supervisor topics in the agreed order', () => {
    expect(ALL.filter((s) => s.audience === 'guard').map((s) => s.title)).toEqual([
      'Start of Shift',
      'On Post',
      'End of Shift',
      'Emergencies on Post',
      'Report an Incident',
      'Offenses & Penalties',
      'Sick or Emergency? Avoid AWOL',
      'Back to Duty',
      'Day-off',
      'Vacation Leave',
      'Uniform & Documents',
      'Pay & Benefits',
      'Concerns & Escalation',
      'Contacts',
    ])
    expect(ALL.filter((s) => s.audience === 'supervisor').map((s) => s.title)).toEqual([
      "When a Guard Can't Report",
      'Back to Duty Screening',
      'Guard Mounting Inspection',
      'Post Visits, Breaks & Cellphones',
      'Beyond 12 Hours Report',
      'VL Processing',
      'Day-off Schedule',
      'Expired Security Licences',
      "Relay a Guard's Concern",
    ])
  })

  it('has unique section ids and the retired combined VL / day-off id is gone', () => {
    const ids = ALL.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).not.toContain('sup-vl-dayoff')
  })
})

describe('topicLink blocks', () => {
  const links = ALL.flatMap((s) => blocksOf(s).flatMap((b) => (b.type === 'topicLink' ? [{ from: s, link: b }] : [])))

  it('finds the links (anti-blindness)', () => {
    expect(links.length).toBeGreaterThanOrEqual(3)
  })

  it('every target is a real section', () => {
    const ids = new Set(ALL.map((s) => s.id))
    for (const { from, link } of links) expect(ids.has(link.sectionId), `${from.id} -> ${link.sectionId}`).toBe(true)
  })

  it('a link in a guard topic points at a topic every guard can open', () => {
    const guardIds = new Set(getSections('guard').map((s) => s.id))
    for (const { from, link } of links) {
      if (from.audience === 'guard') expect(guardIds.has(link.sectionId), `${from.id} -> ${link.sectionId}`).toBe(true)
    }
  })
})

describe('templates', () => {
  it('every template body is plain ASCII, so a text message stays one 160-character part per segment', () => {
    for (const t of templates) expect(t.body, t.id).toMatch(/^[\x20-\x7E\n]*$/)
  })

  it('no template asks two fields under the same label', () => {
    for (const t of templates) {
      const labels = parseTemplate(t.body).fields.map((f) => f.label)
      expect(new Set(labels).size, `${t.id}: ${labels.join(' | ')}`).toBe(labels.length)
    }
  })

  it('every example has a line for each line of its template, in order', () => {
    for (const t of templates) {
      if (!t.example) continue
      expect(t.example.split('\n').length, t.id).toBe(t.body.split('\n').length)
    }
  })

  it('beyond-12: the recalled guard and the extending guard land in their own parts of the message', () => {
    const t = template('beyond-12-hours')
    const p = parseTemplate(t.body)
    const byLabel = (label: string) => p.fields.find((f) => f.label === label)!
    const recalled = byLabel("Recalled Guard's Name")
    const extending = byLabel('Extending guard')
    expect(recalled).toBeDefined()
    expect(extending).toBeDefined()
    const out = renderFilled(p, { [recalled.id]: 'SG Garcia, Leo', [extending.id]: 'SG Mendoza, Paolo' }).split('\n')
    const at = (re: RegExp) => out.findIndex((l) => re.test(l))
    const a = at(/^A\. Incident/)
    const b = at(/^B\. Recalled Guard/)
    const c = at(/^C\. Extending/)
    const who = at(/^Who: SG Mendoza, Paolo$/)
    const recalledLine = at(/^Recalled Guard's Name: SG Garcia, Leo$/)
    expect(a).toBeGreaterThanOrEqual(0)
    expect(who).toBeGreaterThan(a)
    expect(who).toBeLessThan(b)
    expect(recalledLine).toBeGreaterThan(b)
    expect(recalledLine).toBeLessThan(c)
    // Each name is written once.
    expect(out.filter((l) => l.includes('Garcia')).length).toBe(1)
    expect(out.filter((l) => l.includes('Mendoza')).length).toBe(1)
  })

  it('incident report: names its five W\'s in order, goes to the four agreed recipients and never autofills the reporter', () => {
    const t = template('incident-5w')
    expect(t.sendTo).toEqual(['sic', 'supervisor', 'discipline', 'post-deployment'])
    expect(t.body.split('\n').slice(1, 6)).toEqual(['What:', 'Who:', 'Where:', 'When:', 'Why:'])
    expect(parseTemplate(t.body).fields.filter((f) => f.autofill === 'fullName')).toEqual([])
    expect(t.example).toBeTruthy()
  })

  it('the 5 W\'s read What, Who, Where, When, Why in every template that has them', () => {
    for (const id of ['incident-5w', 'leave-application', 'beyond-12-hours']) {
      const heads = template(id)
        .body.split('\n')
        .map((l) => /^(What|Who|Where|When|Why):/.exec(l)?.[1])
        .filter(Boolean)
      expect(heads, id).toEqual(['What', 'Who', 'Where', 'When', 'Why'])
    }
  })

  it('both screening texts ask whether Post Deployment was texted, and the mounting report covers all four checks', () => {
    expect(template('btd-screening').body).toContain('Time Texted Post Deployment:')
    expect(template('btd-screening').body).toContain('4 AWOL BARRIERS SCREENING')
    expect(template('rdo-recommendation').body).toContain('Time texted Post Deployment:')
    const mounting = template('after-mounting-report').body
    for (const line of ['Haircut Violation:', 'Bearing Violation:', 'Incomplete PPE:', 'Incomplete Uniform and Paraphernalia:']) {
      expect(mounting).toContain(line)
    }
    expect(mounting).toContain('Supervisor / SIC:')
    expect(mounting).not.toContain('Officer:')
  })

  it('the guard concern text is the short format and the office format lives in a supervisor topic', () => {
    const guard = template('concern-request')
    expect(guard.sendTo).toEqual(['sic', 'supervisor'])
    expect(guard.body.split('\n')).toHaveLength(6)
    const relay = template('concern-relay')
    expect(relay.sendTo).toEqual(['post-deployment'])
    expect(relay.body.split('\n')).toHaveLength(10)
    expect(section('sup-relay-concern').audience).toBe('supervisor')
    expect(section('concerns').blocks.some((b) => b.type === 'text' && b.text.startsWith('Your Supervisor relays'))).toBe(false)
  })

  it('shift and leave choices are written out in full', () => {
    for (const t of templates) expect(t.body, t.id).not.toMatch(/\bDS\|NS\b|\bSL\|EL\b/)
    expect(template('beyond-12-hours').body).toContain('[Hazard pay: Yes|No]')
  })
})

describe('swap day-off is allowed', () => {
  it('no topic says swaps are banned', () => {
    const text = ALL.flatMap(readerText).join('\n')
    expect(text).not.toMatch(/no swaps|no longer be requested|no longer allowed|can no longer/i)
    expect(text).not.toMatch(/Why no swaps/i)
  })

  it('the guard Day-off topic sends guards to their Supervisor, and the supervisor topics carry the swap link', () => {
    const text = readerText(section('day-off')).join('\n')
    expect(text).toContain('Need to swap day-offs with another guard? Ask your Supervisor. Your Supervisor files the swap request in EagleWatch.')
    expect(text).toContain('Why MDBDDO')
    for (const id of ['day-off', 'sup-day-off']) {
      const link = appLinks(section(id)).find((l) => l.href === quickFileHref('swap_day_off'))
      expect(link, id).toBeDefined()
      expect(link!.for).toBe('supervisor')
    }
    expect(appLinks(section('sup-day-off')).some((l) => l.label === 'File a day-off swap for a guard')).toBe(true)
  })
})

describe('Back to Duty', () => {
  it('the app replaces the Google Form: no external link and no form URL anywhere', () => {
    expect(JSON.stringify(SECTIONS)).not.toContain('forms.gle')
    expect(ALL.flatMap(blocksOf).some((b) => b.type === 'link')).toBe(false)
  })

  it('the supervisor request link sits right after the steps', () => {
    const blocks = blocksOf(section('sup-back-to-duty'))
    const steps = blocks.findIndex((b) => b.type === 'steps')
    const next = blocks[steps + 1]
    expect(next.type).toBe('appLink')
    if (next.type === 'appLink') {
      expect(next.href).toBe(quickFileHref('request_back_to_duty'))
      expect(next.note).toBe('Then send the screening text below to Post Deployment and Discipline.')
    }
  })

  it('the guard waits for the confirmation before reporting for duty', () => {
    const steps = blocksOf(section('back-to-duty')).find((b) => b.type === 'steps')
    expect(steps?.type === 'steps' && steps.items.map((i) => i.title)).toEqual([
      'Report to your Supervisor before your first duty',
      'Wait until your return is confirmed',
      'Take the oral exam at the office',
      'Give your assignment order to your Supervisor',
    ])
  })
})

describe('sick and emergency leave', () => {
  it('the two leave links moved to the supervisor topic', () => {
    const leave = (id: string) => appLinks(section(id)).map((l) => l.href)
    expect(leave('sup-guard-cant-report')).toEqual([quickFileHref('on_sick_leave'), quickFileHref('on_emergency_leave')])
    expect(leave('absent-awol')).toEqual([])
  })
})

describe('Vacation Leave approval', () => {
  it('names Post Deployment and the Deployment Manager as the sender, in the guard and the supervisor topic', () => {
    for (const id of ['vacation-leave', 'sup-vl']) {
      expect(readerText(section(id)).join('\n'), id).toContain('Post Deployment and the Deployment Manager')
    }
    expect(ALL.flatMap(readerText).join('\n')).not.toMatch(/approval message from the Deployment Officer/)
  })

  it('tells a guard they cannot file VL in the app', () => {
    expect(readerText(section('vacation-leave'))).toContain(
      'You cannot file VL in the app. Give your VL form to your Supervisor, who files it for you.',
    )
  })
})

describe('abbreviations are written out', () => {
  it('SIC is expanded at its first use in every topic that uses it (template bodies aside)', () => {
    for (const s of ALL) {
      const text = readerText(s).join('\n')
      const first = /\bSIC\b/.exec(text)
      if (!first) continue
      const around = text.slice(Math.max(0, first.index - 5), first.index + 40)
      expect(around, s.id).toMatch(/Shift-in-Charge/)
    }
  })

  it('no bare tantamount, no emdash or endash in any template body', () => {
    expect(ALL.flatMap(readerText).join('\n')).not.toMatch(/tantamount/i)
    for (const t of templates) expect(t.body, t.id).not.toMatch(/[–—]/)
  })
})

describe('start of shift', () => {
  it('has the four arrival rows and a sound-off example that models arriving early', () => {
    const table = blocksOf(section('start-of-shift')).find((b) => b.type === 'table')
    expect(table?.type === 'table' && table.rows).toHaveLength(4)
    expect(template('sound-off').example).toBe('SG Dela Cruz arrived at Ateneo Law School at 0630H.')
  })

  it('both the text and the app sound-off are asked for, and the Filipino quote closes the topic', () => {
    const blocks = blocksOf(section('start-of-shift'))
    expect(blocks[blocks.length - 1].type).toBe('quote')
    const link = appLinks(section('start-of-shift'))[0]
    expect(link.note).toBe('Also records your arrival in EagleWatch. Still send the text above.')
  })
})

describe('On Post', () => {
  it('starts with the relief rule and carries the one phone rule', () => {
    const rules = blocksOf(section('on-post')).find((b) => b.type === 'rules')
    expect(rules?.type).toBe('rules')
    if (rules?.type !== 'rules') return
    expect(rules.items[0].consequence).toBe('Leaving before you are relieved = abandonment of post')
    expect(rules.items.some((r) => r.consequence === 'Other cellphone use on duty: you can be dismissed')).toBe(true)
  })
})

describe('owner policy answers 2026-11-12 (task E)', () => {
  const everything = (): string[] => [
    ...ALL.flatMap((s) => readerText(s)),
    ...templates.flatMap((t) => [t.title, t.body, t.example ?? '']),
  ]
  const joined = () => everything().join('\n')

  it('says "every 3rd day" the same way everywhere, with the day-3-6-9 example', () => {
    const barrier = ALL.flatMap((s) => blocksOf(s)).flatMap((b) => (b.type === 'rules' ? b.items : [])).find((r) => r.text.includes('leave status update'))!
    expect(barrier.text).toContain('every 3rd day of your leave (day 3, 6, 9')
    expect(barrier.example).toBe('Leave starts Nov 1: send updates on Nov 3, 6 and 9.')
    expect(section('sup-guard-cant-report').blocks.some((b) => b.type === 'steps' && b.items.some((i) => i.text?.includes('every 3rd day of the leave (day 3, 6, 9')))).toBe(true)
    expect(joined()).not.toMatch(/Nov 1, 4 and 7/)
  })

  it('writes post visits as 4 times per 12-hour shift, never "a day"', () => {
    const sup = readerText(section('sup-visitation')).join('\n')
    expect(sup).toContain('4 times per 12-hour shift')
    expect(joined()).not.toMatch(/4 times a day|4x-a-day/)
  })

  it('has the day-off cancelled rule for guard and supervisor', () => {
    const guard = readerText(section('day-off')).join('\n')
    expect(guard).toContain('Day-off cancelled and you will work? Call and text your Supervisor at least 2 hours before the shift.')
    expect(section('day-off').summary).toBe('Day-off cancelled? Call and text your Supervisor 2 hours before the shift. The guard with the most straight duty days goes first.')
    expect(readerText(section('sup-day-off')).join('\n')).toContain('A guard whose day-off is cancelled must call and text you at least 2 hours before the shift.')
  })

  it('restores the unconfirmed day-off = AWOL rule for guard and supervisor (owner ruling 2026-11-13)', () => {
    const rules = blocksOf(section('day-off')).flatMap((b) => (b.type === 'rules' ? b.items : []))
    expect(rules).toContainEqual({
      text: 'Confirm every day-off with your Supervisor by call and text within 15 minutes of your regular duty start (by 0715H for a 0700H duty, by 1915H for a 1900H duty).',
      consequence: 'Unconfirmed day-off = unauthorized day-off = AWOL',
    })
    expect(readerText(section('sup-day-off')).join('\n')).toContain('A day-off that is not confirmed is an unauthorized day-off and counts as AWOL.')
  })

  it('explains hazard pay as AWOL-only, paid by ATD, never for sick or emergency cover, wherever it is explained', () => {
    for (const id of ['day-off', 'sup-guard-cant-report', 'sup-day-off']) {
      const text = readerText(section(id)).join('\n')
      expect(text, id).toContain('only')
      expect(text, id).toContain('ATD (Authority to Deduct)')
      expect(text, id).toContain('A guard recalled to cover sick or emergency leave gets no hazard pay.')
    }
  })

  it('states the missing time in / time out rule in the owner words, and never says the pay is shared', () => {
    const text = readerText(section('start-of-shift')).join('\n')
    expect(text).toContain('No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty.')
    expect(joined()).not.toMatch(/shared (by|among)|divided among|forfeited salary/i)
  })

  it('calls the after-mounting text the Guard Mounting Report, sent after every guard mounting', () => {
    const t = template('after-mounting-report')
    expect(t.title).toBe('Guard Mounting Report')
    expect(t.body.split('\n')[0]).toBe('GUARD MOUNTING REPORT')
    expect(readerText(section('sup-guard-mounting')).join('\n')).toContain('Send this after every guard mounting.')
    expect(everything().some((x) => /violation report/i.test(x))).toBe(false)
    expect(readerText(section('sup-guard-mounting')).join('\n')).not.toMatch(/non-compliant guard, send/)
  })

  it('tells female guards to write LG, and the name line lets the guard pick SG or LG', () => {
    expect(readerText(section('start-of-shift'))).toContain('Female guards write LG (Lady Guard) instead of SG.')
    expect(template('sound-off').body).toBe('[Prefix: SG|LG] [Surname] arrived at [Detachment] at [Time]H.')
    expect(template('leave-application').body).toContain('Who: [Prefix: SG|LG] [Full name]')
    expect(template('rdo-recommendation').body).toContain('Who: [Prefix: SG|LG] [Surname, First name]')
    expect(templates.some((t) => t.body.includes('SG/LG'))).toBe(false)
    expect(template('sound-off').example).toContain('SG Dela Cruz')
    expect(templates.some((t) => /\bSG \[/.test(t.body))).toBe(false)
  })

  it('splits the haircut rule by gender', () => {
    expect(readerText(section('uniform-documents'))).toContain('Haircut every week. Haircut 0 x 1 (male guards). Female guards: hair neatly tied up.')
  })

  it('keeps the quote exactly', () => {
    const q = blocksOf(section('start-of-shift')).find((b) => b.type === 'quote')
    expect(q).toMatchObject({
      lang: 'fil',
      text: 'Kung tayo ay naghihigpit, hindi dahil tayo ay ginigipit. Kung hindi, ayaw lang natin maputol ang inuuwing tinapay sa pamilya.',
    })
  })
})

describe('department "handles" lines (owner 2026-11-12)', () => {
  const handles = (id: string) => (CONTACTS as readonly Contact[]).find((c) => c.id === id)?.handles
  it('says what each department is for, in the owner words', () => {
    expect(handles('deployment')).toBe('New guards')
    expect(handles('post-deployment')).toBe('Old guards: sound-off on arrival, leave texts, transfers, Back to Duty and reliever requests, day-off and VL questions')
    expect(handles('pre-deployment')).toBe('201 file concerns, NBI / Police / Barangay clearances, and requirements before your first post')
    expect(handles('discipline')).toBe('Incident reports, violations, memos and hearings')
    expect(handles('medical')).toBe('Medical exams, fit-to-work, sick leave proof')
    expect(handles('manhour-receiving')).toBe('Submitting your DMC (daily manhour card)')
    expect(handles('manhour-dmc-auditor')).toBe('Questions about hours counted on your DMC')
  })
  it('has the emergency numbers as short codes that dial as tel:911 and tel:143, unchanged (never +63)', () => {
    const all = CONTACTS as readonly Contact[]
    const e911 = all.find((c) => c.id === 'emergency-911')!
    const e143 = all.find((c) => c.id === 'red-cross-143')!
    expect([e911.group, e143.group]).toEqual(['emergency', 'emergency'])
    expect(e911.phones.map(telHref)).toEqual(['tel:911'])
    expect(e143.phones.map(telHref)).toEqual(['tel:143'])
    expect(e911.phones[0].display).toBe('911')
    expect(e143.name).toBe('Philippine Red Cross')
    expect(e911.phones[0].shortCode).toBe(true)
  })
  it('lists the emergency numbers first in the Contacts topic', () => {
    const first = blocksOf(section('contacts'))[0]
    expect(first).toMatchObject({ type: 'contacts', ids: ['emergency-911', 'red-cross-143'] })
  })
  it('gives every department a handles line', () => {
    for (const c of (CONTACTS as readonly Contact[]).filter((x) => x.group === 'department')) expect(c.handles, c.id).toBeTruthy()
  })
})

describe('End of Shift topic (owner 2026-11-12)', () => {
  const eos = () => section('end-of-shift')

  it('is a guard topic right after On Post', () => {
    const ids = ALL.map((s) => s.id)
    expect(eos().audience).toBe('guard')
    expect(ids.indexOf('end-of-shift')).toBe(ids.indexOf('on-post') + 1)
    expect(getSections('guard').map((s) => s.id).slice(0, 3)).toEqual(['start-of-shift', 'on-post', 'end-of-shift'])
  })

  it('has the owner summary and opens with the relief rule and its consequence', () => {
    expect(eos().title).toBe('End of Shift')
    expect(eos().summary).toBe('Stay until your relief guard arrives. Then hand over, time out and leave the area.')
    const first = blocksOf(eos())[0]
    expect(first).toMatchObject({
      type: 'rules',
      items: [{ text: 'Never leave your post until your relief guard has arrived and taken over.', consequence: 'Leaving before you are relieved = abandonment of post' }],
    })
  })

  it('tells the guard what to do when the relief is late, and links to On Post', () => {
    expect(readerText(eos())).toContain('Relief not there at shift start? Call and text your Supervisor, then stay on post.')
    expect(blocksOf(eos())).toContainEqual({ type: 'topicLink', sectionId: 'on-post', label: 'See On Post' })
  })

  it('has the five last-30-minutes steps, with the time-out and leave-the-area notes', () => {
    const steps = blocksOf(eos()).find((b) => b.type === 'steps')
    expect(steps).toMatchObject({ title: 'In your last 30 minutes' })
    if (steps?.type !== 'steps') throw new Error('no steps')
    expect(steps.items.map((i) => i.title)).toEqual([
      'Write your logbook entry',
      'Turn over keys, radio and post items to your relief guard',
      'Brief your relief guard on what happened during your shift',
      'Time out',
      'Leave the area',
    ])
    expect(steps.items[3].text).toBe('Single post: time out in the EagleWatch app. Detachment: time out on the biometrics.')
    expect(steps.items[4].text).toBe('Do not loiter in the area after your shift.')
  })

  it('ends with the no-time-in-or-out rule, and has no template and no in-app link', () => {
    expect(readerText(eos())).toContain('No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty.')
    expect(blocksOf(eos()).some((b) => b.type === 'template' || b.type === 'appLink')).toBe(false)
  })

  it('is announced in What changed for guards, linked to the topic', () => {
    const guard = { items: guardChangeItems('2026-11-12') }
    expect(guard.items.some((i) => /End of Shift/.test(i.text))).toBe(true)
  })
})

describe('Pay & Benefits topic (owner 2026-11-12)', () => {
  const pb = () => section('pay-benefits')
  const allText = () => readerText(pb()).join('\n')

  it('is a guard topic between Uniform & Documents and Concerns & Escalation', () => {
    const ids = ALL.map((s) => s.id)
    expect(pb().audience).toBe('guard')
    expect(ids.indexOf('pay-benefits')).toBe(ids.indexOf('uniform-documents') + 1)
    expect(ids.indexOf('concerns')).toBe(ids.indexOf('pay-benefits') + 1)
    expect(pb().title).toBe('Pay & Benefits')
    expect(pb().summary).toBe('You are paid by ATM twice a month. Pay questions go to your Supervisor first.')
  })

  it('states the pay schedule, the unpaid-duty rule, deductions and the cash advance steps in the owner words', () => {
    const t = allText()
    expect(t).toContain("You are paid through your ATM, twice a month. Each pay covers one cut-off (about 15 days). Payday is about 4 working days after your cut-off ends. The exact dates depend on your detachment's payroll batch: ask your Supervisor for your dates.")
    expect(t).toContain('No time in or time out = the client does not pay for that duty, so we cannot bill it. You will not be paid for that duty.')
    expect(t).toContain('Standard deductions are SSS, PhilHealth and Pag-IBIG. Anything you signed an ATD (Authority to Deduct) for, such as hazard pay after an AWOL, is also deducted. Questions about deductions: Payables / Receivables (see Contacts).')
    const steps = blocksOf(pb()).flatMap((b) => (b.type === 'steps' ? [b] : []))
    expect(steps.map((b) => b.title)).toEqual(['Pay looks wrong?', 'Cash advance (emergencies only)'])
    expect(steps[0].items.map((i) => i.title)).toEqual(['Talk to your Supervisor first', 'Your Supervisor checks it with Payroll'])
    expect(steps[1].items.map((i) => i.title)).toEqual(['Ask your Supervisor', 'Your Supervisor talks to the Benefits officer', 'You need enough receivables', 'Negative net worth in payroll?'])
    expect(steps[1].items[2].text).toBe('Not enough? You need a guarantor.')
    // Owner ruling 2026-11-13: a guarantor for too few receivables, AND a promissory note for a negative net worth.
    expect(steps[1].items[3].text).toBe('You sign a promissory note.')
  })

  it('links to Concerns & Escalation and Contacts, and has no template and no in-app link', () => {
    expect(blocksOf(pb())).toContainEqual({ type: 'topicLink', sectionId: 'concerns', label: 'See Concerns & Escalation' })
    expect(blocksOf(pb())).toContainEqual({ type: 'topicLink', sectionId: 'contacts', label: 'See Contacts' })
    expect(blocksOf(pb()).some((b) => b.type === 'template' || b.type === 'appLink')).toBe(false)
  })

  it('is announced with End of Shift in one What changed line', () => {
    const guard = { items: guardChangeItems('2026-11-12') }
    expect(guard.items.filter((i) => i.audience === 'guard').length).toBeLessThanOrEqual(5)
    expect(guard.items.some((i) => /Pay & Benefits/.test(i.text))).toBe(true)
  })
})

describe('Emergencies on Post topic (owner 2026-11-12)', () => {
  const em = () => section('emergencies')
  const stepsTitled = (t: string) => {
    const b = blocksOf(em()).find((x) => x.type === 'steps' && x.title === t)
    if (b?.type !== 'steps') throw new Error('no steps ' + t)
    return b.items.map((i) => i.title)
  }

  it('sits right after End of Shift and before Report an Incident', () => {
    const guard = getSections('guard').map((s) => s.id)
    expect(guard.slice(0, 5)).toEqual(['start-of-shift', 'on-post', 'end-of-shift', 'emergencies', 'report-incident'])
    expect(em().title).toBe('Emergencies on Post')
    expect(em().audience).toBe('guard')
    expect(em().summary).toBe('Who to call first, and your first 3 steps in a fire, earthquake, hold-up, medical emergency, bomb threat or flood.')
  })

  it('opens with the danger callout "Who to call" and the tappable emergency numbers', () => {
    expect(blocksOf(em())[0]).toMatchObject({
      type: 'callout',
      tone: 'danger',
      title: 'Who to call',
      text: 'Call your Supervisor, then the store manager, then the police. Fire, a hold-up, a bomb threat or someone badly hurt: call 911 first.',
    })
    expect(blocksOf(em())[1]).toMatchObject({ type: 'contacts', ids: ['emergency-911', 'red-cross-143'] })
  })

  it('has six emergencies with exactly 3 numbered steps each, in the owner words', () => {
    const titles = blocksOf(em()).flatMap((b) => (b.type === 'steps' ? [b.title] : []))
    expect(titles).toEqual(['Fire', 'Earthquake', 'Robbery / hold-up', 'Medical emergency', 'Bomb threat', 'Flood'])
    for (const t of titles) expect(stepsTitled(t!), t).toHaveLength(3)
    expect(stepsTitled('Fire')[1]).toBe('Call 911, then your Supervisor and the store manager.')
    expect(stepsTitled('Earthquake')[0]).toBe('Drop, cover and hold on until the shaking stops.')
    expect(stepsTitled('Robbery / hold-up')[2]).toBe('When they are gone and it is safe: call 911, then your Supervisor. Keep people away from what the robbers touched.')
    expect(stepsTitled('Medical emergency')[1]).toBe('Give first aid only if you are trained. Do not move the person unless they are in danger.')
    expect(stepsTitled('Bomb threat')[2]).toBe("Call 911 and your Supervisor, and follow the store manager's evacuation.")
    expect(stepsTitled('Flood')[2]).toBe('Stay on post unless you are told to evacuate, and avoid walking through flood water.')
    expect(readerText(em())).toContain('Threat by phone? Write down the exact words, the time and how the caller sounded.')
  })

  it('has the Never rules, the after-emergency line and the Report an Incident link; no template, no in-app link', () => {
    const never = blocksOf(em()).find((b) => b.type === 'rules')
    if (never?.type !== 'rules') throw new Error('no rules')
    expect(never.title).toBe('Never')
    expect(never.items.map((r) => r.text)).toEqual([
      'Leave your post, except when everyone evacuates.',
      'Chase a suspect.',
      'Fight an armed person.',
      'Talk to the media. Send them to the store manager.',
      'Post photos or videos of the emergency online.',
    ])
    expect(readerText(em())).toContain('After every emergency: send the incident text and file the incident report in the app.')
    expect(blocksOf(em())).toContainEqual({ type: 'topicLink', sectionId: 'report-incident', label: 'See Report an Incident' })
    expect(blocksOf(em()).some((b) => b.type === 'template' || b.type === 'appLink')).toBe(false)
  })

  it('is announced in the single New topics line, with at most 5 guard items', () => {
    const guard = guardChangeItems('2026-11-12')
    const line = guard.find((i) => i.sectionId === 'emergencies')!
    expect(line.text).toBe('New topics: End of Shift, Emergencies on Post, Pay & Benefits.')
    expect(guard.filter((i) => i.audience === 'guard').length).toBeLessThanOrEqual(5)
  })
})

describe('Offenses & Penalties topic (owner rulings 2026-11-13)', () => {
  const op = () => section('offenses-penalties')
  const tables = () => blocksOf(op()).flatMap((b) => (b.type === 'table' ? [b] : []))
  const categories = () => tables().filter((t) => /^[A-H]\. /.test(t.title ?? ''))
  const offenses = () => categories().flatMap((t) => t.rows)
  const text = () => readerText(op()).join('\n')
  const common = () => {
    const b = blocksOf(op()).find((x) => x.type === 'rules' && x.title === 'Most common offenses')
    if (b?.type !== 'rules') throw new Error('no most-common rules')
    return b.items
  }
  const LADDER = "5, 10, 15 days' suspension, then dismissal"

  it('is a guard topic that guards and supervisors both see, right after Report an Incident, with an icon the guide can draw', () => {
    expect(op().audience).toBe('guard')
    expect(op().title).toBe('Offenses & Penalties')
    expect(getSections('guard').map((s) => s.id)).toContain('offenses-penalties')
    expect(getSections('supervisor').map((s) => s.id)).toContain('offenses-penalties')
    const ids = ALL.map((s) => s.id)
    expect(ids.indexOf('offenses-penalties')).toBe(ids.indexOf('report-incident') + 1)
    expect(op().icon).toBe('Gavel')
  })

  it('opens with the penalty ladder, then how penalties work, then the most common offenses, then the full list', () => {
    const blocks = blocksOf(op())
    expect(blocks[0]).toMatchObject({
      type: 'table',
      title: 'The penalty ladder',
      rows: [
        ['1st offense', "5 days' suspension"],
        ['2nd offense', "10 days' suspension"],
        ['3rd offense', "15 days' suspension"],
        ['4th offense', 'Dismissal'],
      ],
    })
    expect(blocks[1]).toMatchObject({ type: 'rules', title: 'How penalties work' })
    expect(blocks[2]).toMatchObject({ type: 'rules', title: 'Most common offenses' })
    expect(blocks.findIndex((b) => b.type === 'table' && /^A\. /.test(b.title ?? ''))).toBeGreaterThan(2)
  })

  it('states the rules around the ladder: 2 years, dismissal on the 1st offense, every client, I Will, uniform, deferment', () => {
    const t = text()
    expect(t).toContain('An offense is cleared from your record after 2 years.')
    expect(t).toContain('Some offenses mean dismissal on the 1st offense.')
    expect(t).toContain('The same schedule applies at every client and every detachment.')
    expect(t).toContain('An "I Will" penalty must be finished before your pay is released.')
    expect(t).toContain('A first uniform offense is a Warning & Promissory.')
    expect(t).toContain('Request for deferment of suspension')
  })

  it('lists the most common offenses in the owner order, each with a penalty', () => {
    const items = common()
    const starts = [
      'AWOL', 'Late', 'Leaving your post for 1', 'Leaving your post for 16', 'Leaving before', 'Sleeping on duty while sitting',
      'Sleeping on duty while lying', 'Using your cellphone', 'Uniform and haircut', 'Logbook and turnover', 'A late, incomplete or missing 5-minute',
    ]
    starts.forEach((p, i) => expect(items[i].text.startsWith(p), `${i}: ${items[i].text}`).toBe(true))
    for (const r of items) expect(r.consequence, r.text).toBeTruthy()
    const by = (p: string) => items.find((r) => r.text.startsWith(p))!
    expect(by('AWOL').text).toContain('less than 2 hours before duty')
    expect(by('Late').text).toContain('arriving after your shift start is disobedience to a lawful order. 16 minutes or more late is AWOL.')
    expect(by('Leaving your post for 1').consequence).toBe(LADDER)
    expect(by('Leaving your post for 16').consequence).toBe('Dismissal on the 1st offense')
    expect(by('Sleeping on duty while sitting').consequence).toBe(LADDER)
    expect(by('Sleeping on duty while lying').consequence).toBe('Dismissal on the 1st offense')
    expect(by('Using your cellphone').consequence).toBe('Dismissal on the 1st offense')
    expect(by('Uniform and haircut').text).toContain('Haircut 0 x 1 for male guards. Female guards: hair neatly tied up.')
    expect(by('Uniform and haircut').consequence).toBe("1st offense: Warning & Promissory. Then 5, 10, 15 days' suspension")
    expect(by('Biometrics').text).toContain('only one fingerprint')
    expect(by('Biometrics').consequence).toBe('Dismissal on the 1st offense')
    expect(by('Taking, eating').text).toContain('leftovers too')
    expect(by('Taking, eating').consequence).toBe('Dismissal on the 1st offense')
    expect(by('Late to guard mounting').consequence).toBe(LADDER)
    expect(by('Unauthorized leave').consequence).toBe(LADDER)
  })

  it('shows disobedience to a lawful order as the 5 / 10 / 15 ladder, never straight dismissal (owner ruling 1)', () => {
    expect(common().find((r) => r.text.startsWith('Disobedience to a lawful order'))!.consequence).toBe(LADDER)
    const a17 = offenses().find((r) => r[0].startsWith('A17 '))!
    expect(a17[0]).toBe('A17 Disobedience to a lawful order')
    expect(a17[2]).toBe(LADDER)
  })

  it('puts refusing to explain in an investigation on the ladder as disobedience, not dismissal (owner 2026-11-13)', () => {
    const row = (code: string) => offenses().find((r) => r[0].startsWith(`${code} `))!
    expect(row('H2')[2]).toBe(LADDER)
    expect(row('H2')[1]).toContain('Counted as disobedience to a lawful order (A17).')
    expect(row('A17')[1]).toContain('refusing to explain in an investigation')
  })

  it('puts every 5-minute report failure on the ladder, missing reports of an emergency or loss too (owner 2026-11-13)', () => {
    const report = common().find((r) => r.text.startsWith('A late, incomplete or missing 5-minute'))!
    expect(report.text).toContain('not reporting an emergency, loss, pilferage or breakage in your area')
    expect(report.consequence).toBe(LADDER)
    expect(common().some((r) => r.text.startsWith('Not reporting an emergency'))).toBe(false)
    const d1 = offenses().find((r) => r[0].startsWith('D1 '))!
    expect(d1[1]).not.toMatch(/not reporting emergencies/)
    expect(offenses().find((r) => r[0].startsWith('A17 '))![1]).toContain('a late, incomplete or missing 5-minute incident report')
  })

  it('has the full list of 46 offenses in categories A to H, 3 columns each, a penalty on every row', () => {
    expect(categories().map((t) => t.title![0])).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'])
    expect(categories().map((t) => t.rows.length)).toEqual([17, 11, 3, 2, 2, 3, 2, 6])
    expect(offenses()).toHaveLength(46)
    for (const t of categories()) expect(t.columns).toEqual(['Offense', 'What it means', 'Penalty'])
    for (const row of offenses()) {
      expect(row).toHaveLength(3)
      for (const cell of row) expect(cell.trim(), row[0]).not.toBe('')
    }
  })

  it('numbers every offense inside its category, with no gap and no repeat', () => {
    for (const t of categories()) {
      const letter = t.title![0]
      t.rows.forEach((row, i) => expect(row[0].startsWith(`${letter}${i + 1} `), `${t.title}: ${row[0]}`).toBe(true))
    }
  })

  it('gives each penalty family the right wording', () => {
    const row = (code: string) => offenses().find((r) => r[0].startsWith(`${code} `))!
    expect(row('A1')[2]).toBe(LADDER)
    expect(row('A14')[2]).toBe('Dismissal on the 1st offense')
    expect(row('A15')[2]).toBe('Dismissal on the 1st offense')
    expect(row('A4')[2]).toContain('no pay')
    expect(row('A5')[2]).toContain('"I Will" 100 times')
    expect(row('B3')[2]).toContain('Pay back the lost or damaged item')
    expect(row('F3')[2]).toBe('Dismissal on the 1st offense')
    expect(row('G1')[2]).toBe("1st offense: Warning & Promissory. Then 5, 10, 15 days' suspension")
    expect(row('D2')[2]).toBe('Dismissal on the 1st offense')
    expect(row('H6')[2]).toBe('Dismissal on the 1st offense')
  })

  it('the topic uses no long dashes and carries no supervisor-only wording', () => {
    expect(text()).not.toMatch(/[—]/)
    expect(text()).not.toMatch(/fewest duty days|exposed posts|6 hours each/)
  })

  it('is announced in What changed for guards, linked to the topic', () => {
    const items = guardChangeItems('2026-11-13')
    expect(items.some((i) => i.sectionId === 'offenses-penalties' && /Offenses & Penalties/.test(i.text))).toBe(true)
  })
})

describe('owner rulings 2026-11-13: edits to existing topics', () => {
  it('says VL without the approval text is punished by the suspension ladder, not dismissal (ruling 7)', () => {
    const t = readerText(section('vacation-leave')).join('\n')
    expect(t).toContain("Going on VL without the approval message from Post Deployment and the Deployment Manager is unauthorized leave. It is punished with 5, 10, 15 days' suspension, then dismissal on the 4th offense.")
    expect(t).not.toMatch(/defiance|punishable by dismissal/i)
  })

  it('grants the referral 5 days of VL once the recruit completes 30 working days (ruling 13)', () => {
    const t = readerText(section('vacation-leave')).join('\n')
    expect(t).toContain('5 days of VL for each recruit you referred. You get the 5 days once your recruit completes 30 working days.')
  })

  it('keeps what the owner confirmed: lateness after shift start, the haircut split, cash advance for emergencies only, the VL blackout', () => {
    const start = readerText(section('start-of-shift'))
    expect(start).toContain('1–15 min after shift start (0701H–0715H)')
    expect(start).toContain('Late: disobedience to a lawful order.')
    expect(readerText(section('uniform-documents'))).toContain('Haircut every week. Haircut 0 x 1 (male guards). Female guards: hair neatly tied up.')
    expect(readerText(section('pay-benefits'))).toContain('Cash advance (emergencies only)')
    expect(readerText(section('vacation-leave'))).toContain('Your dates are outside Holy Week and outside December 10 – January 10.')
  })

  it('announces the new topic, the day-off rule, the VL penalty and the referral in the 2026-11-13 entry, with at most 5 per audience', () => {
    const entry = GUIDE_CHANGES.find((c) => c.version === '2026-11-13')!
    expect(entry).toBeDefined()
    const texts = entry.items.map((i) => i.text).join('\n')
    expect(texts).toMatch(/Offenses & Penalties/)
    expect(texts).toMatch(/did not confirm by call and text counts as AWOL/)
    expect(texts).toMatch(/Vacation Leave without the approval text is now punished with 5, 10, 15 days/)
    expect(texts).toMatch(/once your recruit completes 30 working days/)
    expect(texts).toMatch(/cash advance promissory note/)
    for (const a of ['guard', 'supervisor'] as const) expect(entry.items.filter((i) => i.audience === a).length).toBeLessThanOrEqual(5)
  })
})

describe('training rules folded into existing topics (2026-11-13)', () => {
  const t = (id: string) => readerText(section(id)).join('\n')

  it('guard topics carry the guard-facing rules', () => {
        const onPost = t('on-post')
    expect(onPost).toContain('Write your logbook in 24-hour time (for example 1830H), with an entry every 20 to 30 minutes.')
    expect(onPost).toContain('Answer the post telephone within 3 rings.')
    expect(onPost).toContain('Do not post complaints about EagleWatch, your work or the client on social media.')
    expect(onPost).toContain('Counterfeit money? Do not give it back to the customer. Keep it in an envelope, call the police on their non-emergency line, then tell your Supervisor.')
    expect(onPost).toContain('Never judge a person by how they dress.')
    expect(onPost).toContain('Never say "I don\'t know". Refer the person to the store manager or your Supervisor.')
    const dayOff = t('day-off')
    expect(dayOff).toContain('Stay reachable by phone on your day-off.')
    const dayOffRules = section('day-off').blocks.flatMap((b) => (b.type === 'rules' ? b.items : []))
    expect(dayOffRules.find((r) => r.text.startsWith('Stay reachable'))!.consequence).toBe("5, 10, 15 days' suspension, then dismissal")
    expect(dayOff).toContain('Holy Hour (your rest time): a day-shift guard is not called from 2100H to 0400H, and a night-shift guard is not called from 0900H to 1600H.')
    expect(t('uniform-documents')).toContain('Shine your buckle, badge, whistle and collar pins every day.')
    expect(t('pay-benefits')).toContain('Do not lend money to or borrow money from another guard.')
    expect(t('pay-benefits')).toContain('5-6 lending (lending money at a high interest) is not allowed.')
  })

  it('the Beyond 12 topic sends the supervisor to the EagleWatch form (and still tells them to text it)', () => {
    const s = section('sup-beyond-12')
    expect(appLinks(s)).toContainEqual({ type: 'appLink', for: 'supervisor', label: 'File it in EagleWatch', href: BEYOND_12_NEW_PATH })
    const first = blocksOf(s)[0]
    expect(first.type).toBe('text')
    if (first.type === 'text') expect(first.text).toContain('Send the text and file it in EagleWatch.')
    // a supervisor topic never links a guard link, and the template is still there
    expect(appLinks(s).every((l) => l.for === 'supervisor')).toBe(true)
    expect(template('beyond-12-hours').sendTo).toEqual(['post-deployment', 'manhour-dmc-auditor'])
  })

  it('the Discipline Manager contact is the Discipline Manager everywhere the guide names his title', () => {
    expect(CONTACTS.some((c) => c.id === 'head-5' && (c.role as string) === 'Operations Manager')).toBe(false)
    const allText = ALL.flatMap(readerText).join('\n')
    expect(allText).not.toMatch(/Operations Manager/)
  })

  it('supervisor-only rules live in supervisor topics and never in a guard topic', () => {
    expect(t('sup-day-off')).toContain('Rotate a guard\'s shift no more often than every 15 days.')
    expect(t('sup-day-off')).toContain('Give the guard a day-off before a day-shift to night-shift rotation.')
    expect(t('sup-day-off')).toContain('Rotate guards between covered and exposed posts.')
    expect(t('sup-day-off')).toContain('Recall first the guard with the fewest duty days, and the one who lives nearest to the post.')
    expect(t('sup-day-off')).toContain('Holy Hour: do not call a day-shift guard from 2100H to 0400H, or a night-shift guard from 0900H to 1600H.')
    expect(t('sup-beyond-12')).toContain('The SIC (Shift-in-Charge) or Supervisor sends the extension text within 2 hours from when the extension begins, to Post Deployment and Manhour (DMC Auditor).')
    expect(t('sup-beyond-12')).toContain('Split an extra 12 hours between two guards, 6 hours each.')
    const guardText = getSections('guard').flatMap(readerText).join('\n')
    for (const line of ['fewest duty days', 'covered and exposed posts', 'no more often than every 15 days', 'two guards, 6 hours each', 'sends the extension text']) {
      expect(guardText, line).not.toContain(line)
    }
  })
})

describe('Gate 1 wording (owner decisions 2026-11-14)', () => {
  const t = (id: string) => readerText(section(id)).join('\n')
  const rulesOf = (id: string) => blocksOf(section(id)).flatMap((b) => (b.type === 'rules' ? b.items : []))
  const SUSPENSION = "5, 10, 15 days' suspension, then dismissal"

  it('report-incident keeps the normal recipients and adds the critical-incident callout and contacts', () => {
    const blocks = blocksOf(section('report-incident'))
    expect(t('report-incident')).toContain('Your report goes to your SIC (Shift-in-Charge), your Supervisor, Discipline and Post Deployment.')
    expect(blocks).toContainEqual({
      type: 'callout',
      tone: 'danger',
      title: 'Critical incident',
      text: `If the incident is critical (someone is hurt or killed, property is damaged, or another serious incident such as a fire, robbery or bomb threat), also text Sir ${contactFirstName('head-4')}, Sir ${contactFirstName('head-1')}, Sir ${contactFirstName('head-5')} and the President.`,
    })
    expect(blocks).toContainEqual({
      type: 'contacts',
      title: 'Critical incidents: also text',
      ids: ['head-4', 'head-1', 'head-5', 'senior-2'],
    })
    expect(template('incident-5w').sendTo).toEqual(['sic', 'supervisor', 'discipline', 'post-deployment'])
  })

  it('has the Discipline Manager in the directory, in the head group right after the Senior Operations contact', () => {
    const ids = CONTACTS.map((c) => c.id as string)
    expect(ids.indexOf('head-5')).toBe(ids.indexOf('head-4') + 1)
    const luis = CONTACTS.find((c) => c.id === 'head-5')!
    // The name itself comes from the NEXT_PUBLIC_GUARD_GUIDE_NAMES env var in a real build.
    expect(luis).toMatchObject({ name: expect.any(String), role: 'Discipline Manager', group: 'head' })
    // The number itself comes from the NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES env var in a real build: assert one mobile, not its digits.
    expect(luis.phones).toEqual([{ display: expect.any(String), e164: expect.stringMatching(/^\+63\d{10}$/) }])
  })

  it('has the Training Officer in the department group (the licence notices tell guards to call it)', () => {
    const c = CONTACTS.find((x) => x.id === 'training-officer')!
    expect(c).toMatchObject({ name: 'Training Officer', role: 'Department', group: 'department' })
    expect(c.phones).toEqual([{ display: expect.any(String), e164: expect.stringMatching(/^\+63\d{10}$/) }])
  })

  it('lists every directory contact in the Contacts topic (none left out of its blocks)', () => {
    const listed = new Set(section('contacts').blocks.flatMap((b) => (b.type === 'contacts' ? b.ids : [])))
    expect(CONTACTS.map((c) => c.id).filter((id) => !listed.has(id))).toEqual([])
  })

  it('replaces the fomenting-intrigue report rule and splits the cover-up rule in two', () => {
    const rules = rulesOf('report-incident')
    expect(t('report-incident')).not.toMatch(/fomenting intrigue/i)
    expect(rules).toContainEqual({ text: "A late report, or one with incomplete 5 W's, is a violation.", consequence: SUSPENSION })
    expect(rules).toContainEqual({
      text: "Actively covering up a co-guard's violation gets you the same penalty as the guard who broke the rule.",
      consequence: 'Same penalty as the violator',
    })
    expect(rules).toContainEqual({ text: "Not reporting a co-guard's violation that you saw or knew about.", consequence: SUSPENSION })
  })

  it('keeps HR\'s A10 offense name in the Code of Discipline table', () => {
    expect(t('offenses-penalties')).toContain('A10 Fomenting intrigue')
  })

  it('offenses-penalties says a missed report that caused serious damage can mean dismissal, ladder kept', () => {
    const rule = rulesOf('offenses-penalties').find((r) => r.text.startsWith('A late, incomplete or missing 5-minute'))!
    expect(rule.text.endsWith(' A missed report that caused serious damage can mean dismissal.')).toBe(true)
    expect(rule.consequence).toBe(SUSPENSION)
  })

  it('day-off confirmation has a 15-minute deadline for guard and supervisor, summaries still true', () => {
    expect(t('sup-day-off')).toContain('Every guard confirms their day-off with you by call and text within 15 minutes of their regular duty start (by 0715H for a 0700H duty, by 1915H for a 1900H duty). A day-off that is not confirmed is an unauthorized day-off and counts as AWOL.')
    expect(section('day-off').summary).toBe('Day-off cancelled? Call and text your Supervisor 2 hours before the shift. The guard with the most straight duty days goes first.')
    expect(section('sup-day-off').summary).toBe("The guards' day-off order and swaps, then your own day-off by detachment type.")
  })

  it('on-post tells a guard to report a duty past 12 hours at once', () => {
    expect(t('on-post')).toContain('Will your duty run past 12 hours? Tell your SIC or Supervisor at once. They send the extension text to Post Deployment and Manhour within 2 hours from when the extension begins.')
  })

  it('beyond-12 template goes to Post Deployment and the Manhour DMC Auditor', () => {
    expect(template('beyond-12-hours').sendTo).toEqual(['post-deployment', 'manhour-dmc-auditor'])
    expect(resolveRecipient('manhour-dmc-auditor', { supervisor: null, sic: null } as never, CONTACTS).phone).toBeDefined()
  })

  it('announces the changes in the 2026-11-14 entry, at most 5 per audience', () => {
    const entry = GUIDE_CHANGES.find((c) => c.version === '2026-11-14')!
    expect(entry).toBeTruthy()
    const texts = entry.items.map((i) => i.text).join('\n')
    expect(texts).toContain(`Critical incidents also go to Sir ${contactFirstName('head-4')}, Sir ${contactFirstName('head-1')}, Sir ${contactFirstName('head-5')} and the President.`)
    expect(texts).toContain("A late or incomplete report gets 5, 10, 15 days' suspension, then dismissal.")
    expect(texts).toContain('Confirm your day-off within 15 minutes of your duty start (by 0715H or 1915H).')
    expect(texts).toContain('Duty past 12 hours? Tell your SIC or Supervisor at once.')
    expect(texts).toContain('Send the extension text to Post Deployment and Manhour within 2 hours from when the extension begins.')
    expect(texts).toContain('Guards confirm a day-off within 15 minutes of their duty start.')
    for (const a of ['guard', 'supervisor'] as const) expect(entry.items.filter((i) => i.audience === a).length).toBeLessThanOrEqual(5)
  })
})
