// lib/monitoring/hydration-locate.ts
//
// LAZY half of the #418 locator (eager half: ./hydration-redraw.ts). Given the
// server nodes React threw away and the client nodes it put in their place,
// walk both trees in parallel the way React compared them — element tag and
// text only (production hydration never checks attributes), except that a server
// <input type="hidden"> the client node does not claim is skipped, as React does —
// and name the first place they differ.
//
// What leaves the device: a selector-ish path (tags, ids, data-slot /
// data-testid, two classes) and a short snippet of each side with every WORD
// collapsed to one letter, and every digit group longer than two (maskText). Clock and date
// drift is the usual #418 cause and stays readable from what is left
// ("X 9, ####, 10:42 X" vs "X 9, #### x 10:42 X") — while names, phone
// numbers, codes and free text do not. Attribute values lose every digit too
// (form fields hold birth dates), except the few structural attributes that
// never carry user data.

import type { RedrawSnapshot } from './hydration-redraw'

export type HydrationLocation = {
  /** Where the first difference is, e.g. `main > section[soundoff-list] > li:2 > time`. */
  where: string
  /** The server side of the difference, letters masked; `(none)` if the client added a node. */
  server: string
  /** The client side, letters masked; `(none)` if the server had an extra node. */
  client: string
  /** How many separate places React redrew in this commit (usually 1). */
  groups: number
}

const MAX_WHERE = 200
const MAX_SNIPPET = 240
const MAX_VISITS = 20000
/** Never part of what React hydrates against (hoisted or streaming plumbing). */
const SKIP_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'STYLE', 'META', 'TITLE'])
/** Attribute values that are structure, never user data — kept unmasked. */
const PLAIN_ATTRS = new Set(['class', 'role', 'type', 'data-slot', 'data-testid', 'data-state', 'data-trail'])

/** Each word → one X (or x if it starts lowercase), so not even a name's
 *  length leaves the device. In visible text a 1–2 digit group (an hour, a minute, a
 *  day, a month) is kept — that is where clock drift shows ("10:42" vs
 *  "11:42", "Oct 9" vs "Oct 8") and it cannot identify anyone; every longer
 *  digit group (a year, a phone number, a guard code, an amount) becomes #s.
 *  `strict` masks every digit: attribute values carry form-field values such
 *  as a birth date. */
export function maskText(s: string, strict = false): string {
  return s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\p{L}+/gu, (w) => (/^\p{Lu}/u.test(w) ? 'X' : 'x'))
    .replace(strict ? /\d/g : /\d{3,}/g, (run) => '#'.repeat(run.length))
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

function isElement(n: Node): n is Element {
  return n.nodeType === 1
}

function counts(n: Node): boolean {
  if (isElement(n)) return !SKIP_TAGS.has(n.tagName)
  return n.nodeType === 3 && !!n.nodeValue?.trim()
}

function kids(n: Node): Node[] {
  return Array.from(n.childNodes).filter(counts)
}

/** Same thing in React's eyes: same node kind, same tag / same text. */
function sameShape(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType) return false
  if (isElement(a)) return a.tagName === (b as Element).tagName
  return a.nodeValue === b.nodeValue
}

/** Ids from useId / uuids differ per render and say nothing — collapse them;
 *  a longer number in an id (a record number) is masked like text. */
function scrubId(id: string): string {
  return id
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id')
    .replace(/«[^»]*»|:r[0-9a-z]+:/gi, ':r:')
    .replace(/\d{3,}/g, (run) => '#'.repeat(run.length))
}

/** One path step. `siblings` = the list the node's position is counted in. */
function seg(n: Node, siblings: Node[] | null): string {
  if (!isElement(n)) return '#text'
  let s = n.tagName.toLowerCase()
  if (n.id) s += `#${scrubId(n.id)}`
  const slot = n.getAttribute('data-slot') ?? n.getAttribute('data-testid')
  if (slot) s += `[${slot}]`
  else {
    const cls = (n.getAttribute('class') ?? '')
      .split(/\s+/)
      // Tailwind variants (`md:flex`, `[&>x]:…`) are noise in a path.
      .filter((c) => c && !/[:[\]/]/.test(c))
      .slice(0, 2)
    if (cls.length) s += `.${cls.join('.')}`
  }
  // An id already pins the node; a position next to it is noise.
  if (siblings && !n.id) {
    const same = siblings.filter((x) => isElement(x) && x.tagName === n.tagName)
    if (same.length > 1) s += `:${same.indexOf(n) + 1}`
  }
  return s
}

/** Path from <body> (exclusive) down to `n`, which is attached to the page. */
function livePath(n: Node | null): string[] {
  const out: string[] = []
  for (let cur = n; cur && isElement(cur) && cur.tagName !== 'BODY' && cur.tagName !== 'HTML'; ) {
    const parent: Node | null = cur.parentNode
    out.unshift(seg(cur, parent ? kids(parent) : null))
    cur = parent
  }
  return out
}

function snippet(n: Node | null): string {
  if (!n) return '(none)'
  if (!isElement(n)) return clip(`"${maskText(n.nodeValue ?? '')}"`, MAX_SNIPPET)
  const tag = n.tagName.toLowerCase()
  const attrs = Array.from(n.attributes)
    .slice(0, 8)
    .map((a) => {
      const v = PLAIN_ATTRS.has(a.name) ? clip(a.value, 60) : maskText(a.value, true)
      return v ? `${a.name}="${v}"` : a.name
    })
  const open = `<${[tag, ...attrs].join(' ')}>`
  return clip(`${open}${maskText(n.textContent ?? '')}`, MAX_SNIPPET)
}

function joinPath(steps: string[]): string {
  let out = steps.join(' > ')
  if (out.length <= MAX_WHERE) return out
  // Keep the tail: the end of the path is the part that names the culprit.
  const tail = [...steps]
  while (tail.length > 1 && `… > ${tail.join(' > ')}`.length > MAX_WHERE) tail.shift()
  out = `… > ${tail.join(' > ')}`
  return clip(out, MAX_WHERE)
}

type Found = { server: Node | null; client: Node | null; steps: string[]; clientSeg: string | null }

/** React skips a server <input type="hidden"> the client node does not claim
 *  (only a client hidden input with the same name does): a server-rendered
 *  `<form action={fn}>` always carries a `$ACTION_ID_…` one the client never has. */
function isHiddenInput(n: Node): n is Element {
  return isElement(n) && n.tagName === 'INPUT' && n.getAttribute('type')?.toLowerCase() === 'hidden'
}

function claimsHidden(server: Element, client: Node): boolean {
  return isHiddenInput(client) && client.getAttribute('name') === server.getAttribute('name')
}

/** First difference between two sibling lists, depth-first in document order.
 *  `segAt(j)` names client node j for the path. */
function firstDiff(
  server: Node[],
  client: Node[],
  steps: string[],
  segAt: (i: number) => string,
  budget: { left: number },
): Found | null {
  let i = 0
  let j = 0
  while (i < server.length || j < client.length) {
    if (--budget.left < 0) return null
    const a = server[i] ?? null
    const b = client[j] ?? null
    // Like React: a hidden input the client node does not claim is skipped. One
    // left over once the client list is exhausted is still a difference.
    if (a && b && isHiddenInput(a) && !claimsHidden(a, b)) {
      i++
      continue
    }
    if (!a || !b || !sameShape(a, b)) return { server: a, client: b, steps, clientSeg: b ? segAt(j) : null }
    if (isElement(a) && isElement(b)) {
      const bKids = kids(b)
      const hit = firstDiff(kids(a), bKids, [...steps, segAt(j)], (k) => seg(bKids[k], bKids), budget)
      if (hit) return hit
    }
    i++
    j++
  }
  return null
}

export function locateMismatch(snap: RedrawSnapshot): HydrationLocation | null {
  const groups = snap.groups
  // Newest first: the redraw that raised this #418 is the last thing that ran.
  for (let g = groups.length - 1; g >= 0; g--) {
    const { parent, removed, added } = groups[g]
    const liveSiblings = kids(parent)
    // A top-level client node is positioned by its live twin among the page's
    // children; deeper ones among the frozen clone's.
    const topSeg = (i: number) => {
      const { live, frozen } = added[i]
      return live.parentNode === parent ? seg(live, liveSiblings) : seg(frozen, null)
    }
    const hit = firstDiff(removed, added.map((x) => x.frozen), livePath(parent), topSeg, { left: MAX_VISITS })
    if (!hit) continue
    const last = hit.clientSeg ?? `[server-only ${seg(hit.server!, null)}]`
    return {
      where: joinPath([...hit.steps, last]),
      server: snippet(hit.server),
      client: snippet(hit.client),
      groups: groups.length,
    }
  }
  if (!groups.length) return null
  // React redrew but this walk found no difference (it skips comments and the
  // SKIP_TAGS, and stops after MAX_VISITS nodes): still name the place.
  const last = groups[groups.length - 1]
  return {
    where: joinPath([...livePath(last.parent), '(no difference found)']),
    server: snippet(last.removed[0] ?? null),
    client: snippet(last.added[0]?.frozen ?? null),
    groups: groups.length,
  }
}
