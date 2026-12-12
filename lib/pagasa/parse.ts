// lib/pagasa/parse.ts
//
// Parses the raw HTML from https://www.pagasa.dost.gov.ph/tropical-cyclone/severe-weather-bulletin
// into the fixed PagasaStatus shape.
//
// ISOLATION GUARANTEE: All source-specific selectors, regex patterns, and structural
// assumptions live ONLY in this file. When PAGASA's bulletin format changes, this is
// the only file that needs updating — every downstream consumer is insulated by the
// stable PagasaStatus shape + the quietStatus fallback.
//
// PAGE STRUCTURE (as of June 2026):
//   - Active bulletin: The `.nav-tabs` contains `<a class='swb'>Typhoon "Name"</a>` tabs.
//   - Bulletin header: `<div class="article-header" id="swb">Tropical Cyclone Bulletin #N</div>`
//   - Issued-at line: `<h5>Issued at 11:00 am, 22 June 2026</h5>` in the tab pane.
//   - Signal sections: `<th class="signalnoN">` (N = 1..5) mark each TCWS level.
//   - Affected areas: Nested `<ul>` of `<li>` items under the "Affected Areas" row.
//     Areas that have no signal for a given level show "-" and are skipped.
//   - Quiet state: Empty `.nav-tabs` list, or text "no tropical cyclone within".

import { quietStatus, type PagasaStatus, type PagasaSignal } from './types'

// ─── Quiet markers ──────────────────────────────────────────────────────────

/** Patterns in the page text that confirm NO active cyclone. */
const QUIET_PATTERNS = [
  /no\s+tropical\s+cyclone\s+within/i,
  /there\s+is\s+no\s+tropical\s+cyclone/i,
  /no\s+active\s+tropical\s+cyclone/i,
]

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Strip all HTML tags and decode simple HTML entities. */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Parse `Issued at 11:00 am, 22 June 2026` → ISO string (best effort). */
function parseIssuedAt(raw: string): string | null {
  // Matches: "Issued at 11:00 am, 22 June 2026" or "Issued at 11:00 AM, June 22, 2026" etc.
  const m = raw.match(/issued\s+at\s+[\d:]+\s*(?:am|pm),?\s*(.+?)(?:\s*<|\s*\(|$)/i)
  if (!m) return null
  const dateStr = m[1].trim()
  const d = new Date(dateStr)
  if (!isNaN(d.getTime())) return d.toISOString()
  return null
}

// ─── Signal level extraction ─────────────────────────────────────────────────

/**
 * Extracts the numeric wind signal level from the signalnoN class.
 * `<th class="signalno1">` → 1, `signalno3` → 3, etc.
 */
function extractSignalLevel(thHtml: string): number | null {
  const m = thHtml.match(/class=["'][^"']*signalno(\d)["']/i)
  if (!m) return null
  const n = parseInt(m[1], 10)
  return n >= 1 && n <= 5 ? n : null
}

/**
 * Given the HTML of a signal-level table body (the rows after the `signalnoN` header),
 * extract the list of province/area names from the "Affected Areas" row's nested `<li>`s.
 * Returns an empty array if no real areas found (all "-" entries).
 */
function extractAreasFromTableBody(tbodyHtml: string): string[] {
  // Find the "Affected Areas" cell — it's the <td> after the bg-danger header cell.
  // The affected areas are in the <td> next to the bg-danger td.
  const affectedMatch = tbodyHtml.match(/bg-danger[\s\S]*?<\/td>\s*<td>([\s\S]*?)<\/td>/i)
  if (!affectedMatch) return []

  const areasCellHtml = affectedMatch[1]

  // Extract all <li> text content from the inner nested <ul>s (skip the group headers like Luzon/Visayas/Mindanao)
  const areas: string[] = []

  // The structure is: outer <li> with <strong>Luzon</strong> → inner <ul> → <li>area text</li>
  // We want the inner <li> items (inside the nested <ul>)
  const innerUlMatches = areasCellHtml.match(/<ul>([\s\S]*?)<\/ul>/gi)
  if (innerUlMatches) {
    for (const ulBlock of innerUlMatches) {
      // Extract all <li> items from this inner ul
      const liMatches = ulBlock.match(/<li>([\s\S]*?)<\/li>/gi)
      if (liMatches) {
        for (const li of liMatches) {
          const text = stripTags(li).trim()
          // Skip empty, placeholder "-", and island-group section headers.
          // Luzon/Visayas/Mindanao are structural headers, not provinces.
          // Samar and Palawan are real provinces — do NOT filter them.
          if (!text || text === '-' || /^(Luzon|Visayas|Mindanao)$/i.test(text)) continue
          areas.push(text)
        }
      }
    }
  }

  return areas
}

// ─── Main parser ─────────────────────────────────────────────────────────────

export function parsePagasa(raw: string, fetchedAt: string): PagasaStatus {
  try {
    // 1. Check quiet markers
    for (const pattern of QUIET_PATTERNS) {
      if (pattern.test(raw)) return quietStatus(fetchedAt)
    }

    // 2. Check for active cyclone tabs: `<a class='swb'>Typhoon "Name"</a>`
    // The tab nav will have at least one `class='swb'` or `class="swb"` anchor
    const swbTabMatch = raw.match(/class=["']swb["'][^>]*>([^<]+)<\/a>/i)
    if (!swbTabMatch) return quietStatus(fetchedAt)

    const tabText = stripTags(swbTabMatch[1]).trim()
    if (!tabText) return quietStatus(fetchedAt)

    // 3. Extract cyclone name and category from the tab label.
    // Tab text examples:
    //   `Typhoon "Francisco"`
    //   `Tropical Depression "Amang"`
    //   `Tropical Storm "Betty"`
    //   `Super Typhoon "Carina"`
    const categoryNameMatch = tabText.match(/^([\w\s]+?)\s+"([^"]+)"$/i)
    const cycloneName = categoryNameMatch ? categoryNameMatch[2].trim() : tabText
    const cycloneCategory = categoryNameMatch ? categoryNameMatch[1].trim() : 'Tropical Cyclone'

    // 4. Extract issuedAt from the bulletin (best effort)
    const issuedAt = parseIssuedAt(raw)

    // 5. Parse all signal levels.
    // Pattern: `<th class="signalnoN">` marks the start of each signal section.
    // We split the raw HTML by these `<th class="signalnoN">` headers and process each section.
    const signals: PagasaSignal[] = []

    // Find all signal-level `<th>` entries and the html that follows them
    // We iterate through all `signalnoN` markers
    const signalHeaderRe = /<th\b[^>]*class=["'][^"']*signalno\d[^"']*["'][^>]*>[\s\S]*?<\/th>/gi
    const signalHeaders: Array<{ level: number; index: number }> = []

    let headerMatch: RegExpExecArray | null
    while ((headerMatch = signalHeaderRe.exec(raw)) !== null) {
      const level = extractSignalLevel(headerMatch[0])
      if (level !== null) {
        signalHeaders.push({ level, index: headerMatch.index + headerMatch[0].length })
      }
    }

    // For each header, grab the table body html that follows it (up to the next header or a closing </table>)
    for (let i = 0; i < signalHeaders.length; i++) {
      const { level, index } = signalHeaders[i]
      const sectionEnd = i + 1 < signalHeaders.length ? signalHeaders[i + 1].index : raw.length
      const sectionHtml = raw.slice(index, sectionEnd)

      const areas = extractAreasFromTableBody(sectionHtml)
      for (const province of areas) {
        const trimmed = province.trim()
        if (trimmed) {
          signals.push({ province: trimmed, level: level as 1 | 2 | 3 | 4 | 5 })
        }
      }
    }

    // If no signals were found at all, treat as quiet (no areas under any TCWS)
    if (signals.length === 0) return quietStatus(fetchedAt)

    return {
      active: true,
      cyclone: {
        name: cycloneName,
        category: cycloneCategory,
        updatedAt: issuedAt,
      },
      signals,
      fetchedAt,
    }
  } catch {
    // Any parse error → quiet (never throw)
    return quietStatus(fetchedAt)
  }
}
