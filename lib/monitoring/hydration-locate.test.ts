// @vitest-environment jsdom
// lib/monitoring/hydration-locate.test.ts — the #418 locator end to end on a
// real (jsdom) MutationObserver: server HTML in the page, React's recovery swap
// replayed by hand, take() inside the "tap", then the lazy comparison.
import { describe, it, expect, afterEach } from 'vitest'
import { installRedrawRecorder } from './hydration-redraw'
import { locateMismatch, maskText } from './hydration-locate'

let clock = 0
let recorder: ReturnType<typeof installRedrawRecorder> | null = null

function serve(html: string) {
  document.body.innerHTML = html
  clock = 0
  recorder = installRedrawRecorder({ root: document, MutationObserver, now: () => clock })
  return recorder
}

/** What React does on a #418: drop the boundary's server nodes, insert a client render. */
function redraw(parent: Element, clientHtml: string) {
  for (const n of Array.from(parent.childNodes)) parent.removeChild(n)
  const t = document.createElement('template')
  t.innerHTML = clientHtml
  for (const n of Array.from(t.content.childNodes)) parent.appendChild(n)
}

afterEach(() => {
  recorder?.stop()
  recorder = null
  document.body.innerHTML = ''
})

const LIST = (when: string) => `
  <section data-slot="soundoff-list" class="space-y-2 md:grid">
    <ul>
      <li><span>Juan Dela Cruz</span><time>Oct 9, 2026, 8:01 AM</time></li>
      <li><span>Ma. Niña Santos</span><time>${when}</time></li>
    </ul>
  </section>`

describe('hydration locator (recorder + locateMismatch)', () => {
  it('names a clock-drift text mismatch, masking letters but keeping the digits', () => {
    const rec = serve(`<main><div id="b">${LIST('Oct 9, 2026, 10:42 AM')}</div></main>`)
    redraw(document.getElementById('b')!, LIST('Oct 9, 2026 at 10:42 AM'))
    const snap = rec.take()
    expect(snap).not.toBeNull()
    expect(locateMismatch(snap!)).toEqual({
      where: 'main > div#b > section[soundoff-list] > ul > li:2 > time > #text',
      server: '"X 9, ####, 10:42 X"',
      client: '"X 9, #### x 10:42 X"',
      groups: 1,
    })
  })

  it('names an element-type mismatch with masked attribute values', () => {
    const rec = serve(`<main><div id="b"><p class="note" aria-label="For Juan">Hi</p></div></main>`)
    redraw(document.getElementById('b')!, `<div class="note" aria-label="For Juan">Hi</div>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > div.note')
    expect(loc.server).toBe('<p class="note" aria-label="X X">X')
    expect(loc.client).toBe('<div class="note" aria-label="X X">X')
  })

  it('reports the breadcrumb trail shape (data-trail) unmasked, but masks other data attributes', () => {
    const rec = serve('<main><div id="b"><a data-trail="3:url" data-who="Juan 12345">Hi</a></div></main>')
    redraw(document.getElementById('b')!, '<span data-trail="placeholder" data-who="Juan 12345">Hi</span>')
    const loc = locateMismatch(rec.take()!)!
    expect(loc.server).toBe('<a data-trail="3:url" data-who="X #####">X')
    expect(loc.client).toBe('<span data-trail="placeholder" data-who="X #####">X')
  })

  it('names a node only the server had, and one only the client has', () => {
    let rec = serve(`<main><div id="b"><ul><li>a</li><li>b</li></ul></div></main>`)
    redraw(document.getElementById('b')!, `<ul><li>a</li></ul>`)
    let loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > ul > [server-only li]')
    expect(loc.client).toBe('(none)')
    rec.stop()

    rec = serve(`<main><div id="b"><ul><li>a</li></ul></div></main>`)
    redraw(document.getElementById('b')!, `<ul><li>a</li><li>b</li></ul>`)
    loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > ul > li:2')
    expect(loc.server).toBe('(none)')
  })

  it('positions a top-level client node among the live parent children', () => {
    const rec = serve(`<main><aside>x</aside><div id="b"><section>1</section></div></main>`)
    redraw(document.getElementById('b')!, `<section>2</section>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#b > section > #text')
  })

  it('compares the client tree as it was at take(), not after later effects', () => {
    const rec = serve(`<main><div id="b"><b>1</b></div></main>`)
    const b = document.getElementById('b')!
    redraw(b, `<b>2</b>`)
    const snap = rec.take()!
    b.querySelector('b')!.textContent = '1' // a later effect "fixes" the DOM
    expect(locateMismatch(snap)!.client).toBe('"2"')
  })

  it('ignores React streaming moves ($RC) and fallback removal — nothing was redrawn', () => {
    const rec = serve(`<main><div id="b"><p>Loading…</p></div><div hidden id="S:0"><p>Done</p></div></main>`)
    const b = document.getElementById('b')!
    const hidden = document.getElementById('S:0')!
    b.removeChild(b.firstChild!) // fallback out
    b.appendChild(hidden.firstChild!) // content moved in
    hidden.remove()
    expect(rec.take()).toBeNull()
  })

  it('a node moved OUT of a parent is not a server node React threw away', () => {
    const rec = serve(`<main><div id="b"><p>kept</p></div><div id="elsewhere"></div></main>`)
    const b = document.getElementById('b')!
    document.getElementById('elsewhere')!.appendChild(b.firstChild!) // re-parented, not redrawn
    b.appendChild(document.createElement('i')) // and an unrelated insert
    expect(rec.take()).toBeNull()
  })

  it('judges the current task first: a redraw from an earlier task is not this #418', async () => {
    const rec = serve(`<main><div id="a"><i>1</i></div><div id="b"><b>1</b></div></main>`)
    redraw(document.getElementById('a')!, `<i>2</i>`)
    await Promise.resolve() // an earlier task, delivered to the buffer
    clock = 1_000
    redraw(document.getElementById('b')!, `<b>2</b>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > b > #text')
    expect(loc.groups).toBe(1)
  })

  it('orders redraws by their LATEST change: a parent touched early and redrawn last wins', () => {
    const rec = serve(`<main><div id="a"><em>x</em><i>1</i></div><div id="b"><b>1</b></div></main>`)
    const a = document.getElementById('a')!
    a.removeChild(a.querySelector('em')!) // incidental, the first counted record under A
    redraw(document.getElementById('b')!, `<b>2</b>`) // an unrelated replacement under B
    redraw(a, `<i>2</i>`) // then the recovery under A
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toMatch(/^main > div#a > /)
    expect(loc.groups).toBe(2)
  })

  it('a node born in the run and removed again is not server content', () => {
    const rec = serve(`<main><div id="a"><i>1</i></div></main>`)
    const a = document.getElementById('a')!
    a.insertBefore(document.createElement('span'), a.firstChild) // a client-only node, first in line
    redraw(a, `<i>2</i>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#a > i > #text')
  })

  it('a server node moved within its parent and then redrawn counts once, at its last place', () => {
    const rec = serve(`<main><div id="a"><i>1</i><b>2</b></div></main>`)
    const a = document.getElementById('a')!
    a.insertBefore(a.querySelector('b')!, a.firstChild) // b moves in front of i
    redraw(a, `<b>2</b><i>9</i>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#a > i > #text')
    expect(loc.server).toBe('"1"')
  })

  it('streamed content moved in by $RC and then thrown away by the recovery is the SERVER side', async () => {
    const rec = serve(
      `<main><div id="b"><p>Loading…</p></div><div hidden id="S:0"><ul><li>9:58 AM</li></ul></div></main>`,
    )
    const b = document.getElementById('b')!
    const hidden = document.getElementById('S:0')!
    b.removeChild(b.firstChild!) // $RC: fallback out …
    b.appendChild(hidden.firstChild!) // … streamed content in
    hidden.remove()
    await Promise.resolve() // $RC ran in its own task
    clock = 50
    redraw(b, `<ul><li>10:58 AM</li></ul>`) // hydration rejects it
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > ul > li > #text')
    expect(loc.server).toBe('"9:58 X"')
    expect(loc.client).toBe('"10:58 X"')
  })

  it('still finds the move-then-redraw when both landed in the same run', () => {
    const rec = serve(`<main><div id="b"></div><div hidden id="S:0"><ul><li>9:58</li></ul></div></main>`)
    const b = document.getElementById('b')!
    b.appendChild(document.getElementById('S:0')!.firstChild!)
    redraw(b, `<ul><li>10:58</li></ul>`)
    expect(locateMismatch(rec.take()!)!.server).toBe('"9:58"')
  })

  it('keeps only a few seconds of records, and nothing once stopped', async () => {
    const rec = serve(`<main><div id="b"><i>1</i></div></main>`)
    redraw(document.getElementById('b')!, `<i>2</i>`)
    await Promise.resolve() // delivered to the observer callback (buffered)
    clock = 10_000
    expect(rec.take()).toBeNull()

    redraw(document.getElementById('b')!, `<i>3</i>`)
    rec.stop()
    expect(rec.take()).toBeNull()
  })

  it('still finds a redraw that was already delivered to the callback', async () => {
    const rec = serve(`<main><div id="b"><i>1</i></div></main>`)
    redraw(document.getElementById('b')!, `<i>2</i>`)
    await Promise.resolve()
    clock = 1_000
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#b > i > #text')
  })

  it('keeps the tail of a very deep path within 200 characters', () => {
    const open = Array.from({ length: 40 }, (_, i) => `<div class="level${i}">`).join('')
    const close = '</div>'.repeat(40)
    const rec = serve(`<main><div id="b">${open}<em>1</em>${close}</div></main>`)
    redraw(document.getElementById('b')!, `${open}<em>2</em>${close}`)
    const where = locateMismatch(rec.take()!)!.where
    expect(where.length).toBeLessThanOrEqual(200)
    expect(where.startsWith('… > ')).toBe(true)
    expect(where.endsWith('div.level39 > em > #text')).toBe(true)
  })

  it('falls back to naming the redrawn place when the trees now match', () => {
    const rec = serve(`<main><div id="b"><i>1</i></div></main>`)
    redraw(document.getElementById('b')!, `<i>1</i>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#b > (no difference found)')
  })
})

describe('hydration locator: server hidden inputs React skips', () => {
  const ACTION = '<input type="hidden" name="$ACTION_ID_abc">'

  it('a server action form\'s hidden input is not the difference; the later real one is', () => {
    const rec = serve(`<main><div id="b"><form>${ACTION}<button>Sign out</button><time>10:00 AM</time></form></div></main>`)
    redraw(document.getElementById('b')!, `<form><button>Sign out</button><time>11:00 AM</time></form>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > form > time > #text')
    expect(loc.server).toBe('"10:00 X"')
    expect(loc.client).toBe('"11:00 X"')
  })

  it('a form whose only difference is the skipped hidden input falls back to "no difference found"', () => {
    const rec = serve(`<main><div id="b"><form>${ACTION}<button>Sign out</button></form></div></main>`)
    redraw(document.getElementById('b')!, `<form><button>Sign out</button></form>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#b > (no difference found)')
  })

  it('a hidden input with the same name on both sides compares normally', () => {
    const rec = serve(`<main><div id="b"><input type="hidden" name="csrf"><time>10:00 AM</time></div></main>`)
    redraw(document.getElementById('b')!, `<input type="hidden" name="csrf"><time>11:00 AM</time>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > time > #text')
    expect(loc.server).toBe('"10:00 X"')
  })

  it('a server hidden input is skipped when the client has a hidden input of a different name', () => {
    const rec = serve(`<main><div id="b">${ACTION}<input type="hidden" name="csrf"><button>Go</button></div></main>`)
    redraw(document.getElementById('b')!, `<input type="hidden" name="csrf"><button>Go</button>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#b > (no difference found)')
  })

  it('a server hidden input left over after the client list ends is still reported', () => {
    const rec = serve(`<main><div id="b"><button>Go</button>${ACTION}</div></main>`)
    redraw(document.getElementById('b')!, `<button>Go</button>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.where).toBe('main > div#b > [server-only input]')
    expect(loc.client).toBe('(none)')
  })
})

describe('maskText', () => {
  it('collapses every word (any script) to one letter, keeping punctuation and spacing', () => {
    expect(maskText('  Ma. Niña  Santos\n 10:42 AM ')).toBe('X. X X 10:42 X')
  })

  it('keeps 1–2 digit groups (times, days) and masks every longer one', () => {
    expect(maskText('Call 09171234567 or 0917-123-4567')).toBe('X ########### x ####-###-####')
    expect(maskText('(02) 2000 2026')).toBe('(02) #### ####')
    expect(maskText('Guard EW-20341, ₱1,234.50')).toBe('X X-#####, ₱1,###.50')
    expect(maskText('Oct 9, 2026, 10:42:05 AM · 2026-10-09')).toBe('X 9, ####, 10:42:05 X · ####-10-09')
  })

  it('leaks no word length: a short and a long name mask the same', () => {
    expect(maskText('Juan Cruz')).toBe(maskText('Maximiliano Orlentavisa'))
  })

  it('strict mode (attribute values) masks every digit', () => {
    expect(maskText('1990-01-02', true)).toBe('####-##-##')
  })

  it('a birth date in a form field never leaves the device', () => {
    const rec = serve(`<main><div id="b"><input type="date" name="birthdate" value="1990-01-02"></div></main>`)
    redraw(document.getElementById('b')!, `<span>x</span>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.server).toBe('<input type="date" name="x" value="####-##-##">')
    expect(loc.server).not.toMatch(/1990|01-02/)
  })

  it('masks a record number in an id on the path', () => {
    const rec = serve(`<main><div id="employee-20341"><i>1</i></div></main>`)
    redraw(document.getElementById('employee-20341')!, `<i>2</i>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#employee-##### > i > #text')
  })

  it('masks a phone number in a tel: link, attribute and text', () => {
    const rec = serve(`<main><div id="b"><a href="tel:09171234567">0917 123 4567</a></div></main>`)
    redraw(document.getElementById('b')!, `<span>x</span>`)
    expect(locateMismatch(rec.take()!)!.server).toBe('<a href="x:###########">#### ### ####')
  })

  it('keeps 1–2 digit groups (times, days) and masks every longer one', () => {
    expect(maskText('Call 09171234567 or 0917-123-4567')).toBe('X ########### x ####-###-####')
    expect(maskText('(02) 2000 2026')).toBe('(02) #### ####')
    expect(maskText('Guard EW-20341, ₱1,234.50')).toBe('X X-#####, ₱1,###.50')
    expect(maskText('Oct 9, 2026, 10:42:05 AM · 2026-10-09')).toBe('X 9, ####, 10:42:05 X · ####-10-09')
  })

  it('strict mode (attribute values) masks every digit', () => {
    expect(maskText('1990-01-02', true)).toBe('####-##-##')
  })

  it('a birth date in a form field never leaves the device', () => {
    const rec = serve(`<main><div id="b"><input type="date" name="birthdate" value="1990-01-02"></div></main>`)
    redraw(document.getElementById('b')!, `<span>x</span>`)
    const loc = locateMismatch(rec.take()!)!
    expect(loc.server).toBe('<input type="date" name="x" value="####-##-##">')
    expect(loc.server).not.toMatch(/1990|01-02/)
  })

  it('masks a record number in an id on the path', () => {
    const rec = serve(`<main><div id="employee-20341"><i>1</i></div></main>`)
    redraw(document.getElementById('employee-20341')!, `<i>2</i>`)
    expect(locateMismatch(rec.take()!)!.where).toBe('main > div#employee-##### > i > #text')
  })

  it('masks a phone number in an attribute (tel: link) too', () => {
    const a = document.createElement('a')
    a.setAttribute('href', 'tel:09171234567')
    a.textContent = '0917 123 4567'
    document.body.innerHTML = '<main><div id="b"></div></main>'
    const rec = installRedrawRecorder({ root: document, MutationObserver, now: () => 0 })
    const b = document.getElementById('b')!
    b.appendChild(a)
    b.removeChild(a)
    rec.stop()
    // Snippet masking is shared by both sides; check it through a real location.
    const rec2 = serve(`<main><div id="b"><a href="tel:09171234567">0917 123 4567</a></div></main>`)
    redraw(document.getElementById('b')!, `<span>x</span>`)
    expect(locateMismatch(rec2.take()!)!.server).toBe('<a href="x:###########">#### ### ####')
  })
})
