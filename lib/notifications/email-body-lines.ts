// lib/notifications/email-body-lines.ts
// Shared line-by-line body renderer for notification emails. Pure (no
// 'server-only') so it is unit-testable and importable from either body module.
//
// A digest body (document expiry, guard fatigue, SA payroll close, …) is a
// multi-line string with `\n` separators and, for grouped digests, sub-headers
// of the form `— Group Name —`. HTML collapses raw newlines to spaces, which is
// what turned the daily digest email into one unreadable run-on paragraph
// (fixed for the admin body in #695). Rendering line-by-line instead: blank
// lines become vertical space, `— header —` lines become bold sub-headers,
// everything else a normal line. Single-line bodies — the common one-line
// notification — render exactly as one line, unchanged.

import { isLicenceCountLine, LICENCE_COUNT_HREF } from './parse-digest'

const HEADER_RE = /^—\s*(.+?)\s*—$/

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]!))
}

export type BodyLinesOptions = {
  /** Absolute app origin (no trailing slash). With it the digest's licence count line is a link to the Licences list; without it, plain text. */
  appUrl?: string
}

export function renderBodyLines(body: string, opts: BodyLinesOptions = {}): string {
  const parts: string[] = []
  const appUrl = opts.appUrl?.replace(/\/+$/, '')
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line === '') {
      // Preserve paragraph breaks (e.g. a digest's trailing "Open the … page")
      // as a little breathing room rather than a collapsed space.
      parts.push('<div style="height:8px"></div>')
      continue
    }
    const header = line.match(HEADER_RE)
    if (header) {
      parts.push(
        `<p style="margin:14px 0 4px; font-size:13px; font-weight:600; color:#0f172a">${escapeHtml(header[1])}</p>`,
      )
    } else if (appUrl && isLicenceCountLine(line)) {
      parts.push(
        `<p style="margin:0 0 3px; font-size:14px; line-height:1.5"><a href="${escapeHtml(appUrl + LICENCE_COUNT_HREF)}" style="color:#2563eb">${escapeHtml(line)}</a></p>`,
      )
    } else {
      parts.push(
        `<p style="margin:0 0 3px; font-size:14px; color:#334155; line-height:1.5">${escapeHtml(line)}</p>`,
      )
    }
  }
  return parts.join('')
}
