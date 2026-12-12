import zlib from 'node:zlib'

// Text of a PDF made by @react-pdf/renderer, for e2e assertions on a generated DMC.
//
// No PDF text library is installed (no pdfjs-dist / pdf-parse) and the machine has no poppler, so this reads the
// file directly: inflate each content stream, then pull the strings out of the TJ / Tj show-text operators.
// That works because every DMC PDF uses the standard Helvetica fonts, which pdfkit writes as plain WinAnsi bytes
// (<hex> strings). It would NOT read a PDF with an embedded subset font (glyph ids, no ToUnicode lookup here);
// pdfTextRuns() throws when it finds no text at all, so such a PDF fails loudly instead of "containing nothing".
//
// One run is one text element as laid out by react-pdf (a cell, a label, a line). Kerning offsets inside a TJ
// array are dropped, so a run reads as the words a person would read.

function hexToLatin1(hex: string): string {
  return Buffer.from(hex.replace(/\s+/g, ''), 'hex').toString('latin1')
}

function literalToLatin1(lit: string): string {
  return lit.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_m, g: string) => {
    switch (g) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case 'b': return '\b'
      case 'f': return '\f'
      case '(': case ')': case '\\': return g
      default: return String.fromCharCode(parseInt(g, 8))
    }
  })
}

/** Every text run in the PDF, in content-stream order. */
export function pdfTextRuns(pdf: Buffer): string[] {
  const raw = pdf.toString('latin1')
  const runs: string[] = []
  const streamStart = /stream\r?\n/g
  let m: RegExpExecArray | null
  while ((m = streamStart.exec(raw))) {
    const from = m.index + m[0].length
    const to = raw.indexOf('endstream', from)
    if (to < 0) break
    let content: string
    try {
      content = zlib.inflateSync(Buffer.from(raw.slice(from, to), 'latin1')).toString('latin1')
    } catch {
      continue   // not a flate stream (an image, a font file, ...)
    }
    if (!content.includes('BT')) continue
    for (const op of content.matchAll(/\[((?:[^\]\\]|\\.)*)\]\s*TJ|(<[0-9a-fA-F\s]*>|\((?:[^()\\]|\\.)*\))\s*Tj/g)) {
      const body = op[1] ?? op[2]
      let run = ''
      for (const s of body.matchAll(/<([0-9a-fA-F\s]*)>|\(((?:[^()\\]|\\.)*)\)/g)) {
        run += s[1] !== undefined ? hexToLatin1(s[1]) : literalToLatin1(s[2])
      }
      if (run) runs.push(run)
    }
  }
  if (!runs.length) throw new Error('pdf-text: no text found (not a standard-font PDF, or the file is empty)')
  return runs
}

/** All runs joined by newlines: use for "does the PDF say X" substring checks. */
export function pdfText(pdf: Buffer): string {
  return pdfTextRuns(pdf).join('\n')
}
