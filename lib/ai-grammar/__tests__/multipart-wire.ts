// lib/ai-grammar/__tests__/multipart-wire.ts
// Test helper (not a test file): what a FormData looks like AFTER the browser sends it to a Server Action. Every Server
// Action call carrying a FormData goes out as multipart/form-data, and the multipart encoding turns each LF / lone CR
// in a string value into CRLF (prod stores every multi-line CI/UIR narrative as CRLF). An in-process
// `action(new FormData())` skips that step, so a parity test that feeds the action directly would pin LF bytes the real
// action never sees. undici (Node's fetch) encodes exactly like a browser.
export async function overTheWire(fd: FormData): Promise<FormData> {
  return new Response(fd).formData()
}
