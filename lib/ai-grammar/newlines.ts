// Line-break forms (pure). Every multi-line CI / UIR narrative is saved through a
// multipart form, which turns each line break into CRLF (WHATWG "multipart/form-data
// encoding algorithm") — on prod every multi-line what_text is CRLF, none LF-only. The
// model works in LF, so the review path sends lfNewlines(text) and turns its answer
// back with matchNewlines before storing it.

/** Every line break as CRLF — exactly what multipart/form-data encoding does to a string value. */
export function crlfNewlines(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\r\n')
}
/** Every line break as LF — the form the textarea and the model work in. */
export function lfNewlines(text: string): string {
  return text.replace(/\r\n|\r/g, '\n')
}
/** `text` in the line-break form of `original`: CRLF when the original carries one, as given otherwise. */
export function matchNewlines(text: string, original: string): string {
  return /\r/.test(original) ? crlfNewlines(text) : text
}
/** True when `a` and `b` differ at most in their line-break form (CRLF / LF / lone CR) — a textarea hands back LF where the saved text is CRLF. */
export function sameIgnoringNewlineStyle(a: string, b: string): boolean {
  return lfNewlines(a) === lfNewlines(b)
}
