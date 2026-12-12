// lib/guard-guide/search.ts
//
// Topic search for the guide index. `sectionSearchText` flattens one section into a plain string (on the server
// for the live guide, in the browser from the saved copy for the offline one); `matchSections` runs in the browser
// over those strings. Client-safe: the Section type is a TYPE import and the contact directory is an ARGUMENT (the
// live page passes CONTACTS, the offline reader its saved directory), so this file never imports contacts.ts and
// the offline import graph stays free of the bundled directory.
// Only the sections the viewer may read are ever passed in, so a guard's strings hold no supervisor text.
import { canSeeAppLink, type GuideViewer } from './app-links'
import type { Section } from './guard-guide'

export interface SearchItem {
  id: string
  title: string
  summary: string
  /** `sectionSearchText(section)`: title, summary, then every block's text. */
  text: string
}

export interface SearchHit {
  id: string
  /** Set only when the match is in the body and not already visible in the title or summary. */
  snippet?: string
}

/**
 * Title, summary and all block text of a section as one string (title and summary first, one per line).
 * An in-app link the viewer cannot see (GuideBlocks hides it) adds no text, so a search never quotes a button
 * the opened topic does not show; no viewer fails closed.
 */
export function sectionSearchText(
  section: Section,
  viewer: GuideViewer | undefined,
  directory: readonly { id: string; name: string }[],
): string {
  const contactName = new Map<string, string>(directory.map((c) => [c.id, c.name]))
  const parts: string[] = [section.title, section.summary]
  const add = (...v: (string | undefined)[]) => {
    for (const s of v) if (s) parts.push(s)
  }
  for (const block of section.blocks) {
    switch (block.type) {
      case 'text':
        add(block.text)
        break
      case 'callout':
        add(block.title, block.text)
        break
      case 'rules':
        add(block.title)
        for (const r of block.items) add(r.text, r.consequence, r.example)
        break
      case 'steps':
        add(block.title)
        for (const s of block.items) add(s.title, s.text)
        break
      case 'checklist':
        add(block.title, ...block.items)
        break
      case 'table':
        add(block.title, ...block.columns)
        for (const row of block.rows) add(...row)
        break
      case 'template':
        add(block.template.title, block.template.body, block.template.example)
        break
      case 'contacts':
        add(block.title)
        for (const id of block.ids) add(contactName.get(id))
        break
      case 'link':
        add(block.label)
        break
      case 'quote':
        add(block.text)
        break
      case 'appLink':
        if (canSeeAppLink(block.for, viewer)) add(block.label, block.note)
        break
      default: {
        // A block type added later is searchable by its label when it has one.
        const label = (block as { label?: unknown }).label
        if (typeof label === 'string') add(label)
      }
    }
  }
  return parts.join('\n')
}

/**
 * Lower-case, accents removed, only letters/digits kept (hyphens and apostrophes vanish, so "day-off" and
 * "dayoff" are one word), whitespace runs become one space. `map[i]` is the index in `text` of norm[i].
 */
function normalizeWithMap(text: string): { norm: string; map: number[] } {
  let norm = ''
  const map: number[] = []
  let i = 0
  for (const ch of text) {
    const folded = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    for (const f of folded) {
      if (/[\p{L}\p{N}]/u.test(f)) {
        norm += f
        map.push(i)
      } else if (/\s/u.test(f) && norm !== '' && !norm.endsWith(' ')) {
        norm += ' '
        map.push(i)
      }
    }
    i += ch.length
  }
  return { norm, map }
}

export function normalizeForSearch(text: string): string {
  return normalizeWithMap(text).norm.trim()
}

const SNIPPET_MAX = 90

function snippetAround(text: string, start: number, wordLen: number): string {
  const body = text.replace(/\s+/g, ' ')
  // `start` indexes the raw text; re-find the same spot in the collapsed copy by collapsing the prefix too.
  const at = text.slice(0, start).replace(/\s+/g, ' ').length
  const core = SNIPPET_MAX - 2
  let from = Math.max(0, at - Math.floor((core - wordLen) / 3))
  let to = Math.min(body.length, from + core)
  from = Math.max(0, Math.min(from, to - core))
  // Start and end on a word edge when the cut falls inside a word.
  if (from > 0) {
    const sp = body.indexOf(' ', from)
    if (sp !== -1 && sp < at) from = sp + 1
  }
  if (to < body.length) {
    const sp = body.lastIndexOf(' ', to)
    if (sp > at + wordLen) to = sp
  }
  return `${from > 0 ? '…' : ''}${body.slice(from, to).trim()}${to < body.length ? '…' : ''}`
}

/**
 * Items matching every word of `query` (case, accents, hyphens and apostrophes ignored), in their original order.
 * A blank query matches all. A hit found only in the body (not in the title or summary) carries a short snippet.
 */
export function matchSections(query: string, items: readonly SearchItem[]): SearchHit[] {
  const words = normalizeForSearch(query).split(' ').filter(Boolean)
  if (words.length === 0) return items.map((i) => ({ id: i.id }))
  const hits: SearchHit[] = []
  for (const item of items) {
    const { norm, map } = normalizeWithMap(item.text)
    if (!words.every((w) => norm.includes(w))) continue
    const head = normalizeForSearch(`${item.title}\n${item.summary}`)
    const missing = words.find((w) => !head.includes(w))
    if (!missing) {
      hits.push({ id: item.id })
      continue
    }
    // Look for the word after the title and summary, so the snippet shows body text, not the heading again.
    const headLen = item.text.startsWith(`${item.title}\n${item.summary}\n`) ? item.title.length + item.summary.length + 2 : 0
    let from = 0
    while (from < map.length && map[from] < headLen) from++
    let pos = norm.indexOf(missing, from)
    if (pos === -1) pos = norm.indexOf(missing)
    hits.push({ id: item.id, snippet: snippetAround(item.text, map[pos], missing.length) })
  }
  return hits
}

/** Titles of the message templates in a section, in order (empty when it has none). Server side: the client gets these as plain strings. */
export function templateTitles(section: Section): string[] {
  const titles: string[] = []
  for (const block of section.blocks) if (block.type === 'template') titles.push(block.template.title)
  return titles
}

/**
 * Only the topics that carry at least one message template, in their original order. Works on the audience-filtered
 * items the server already sent, so it adds no text of its own.
 */
export function topicsWithTemplates<T extends { templates?: readonly string[] }>(items: readonly T[]): T[] {
  return items.filter((i) => (i.templates?.length ?? 0) > 0)
}
