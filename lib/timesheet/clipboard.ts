// Puts on the clipboard what the server hands out for one press. Client side.

/**
 * `getText` asks the server; it throws when the server says no or the call does not come back, and then the clipboard keeps what it had.
 * The write starts inside the press with the text as a promise (Safari allows no wait between press and copy); a browser without
 * ClipboardItem waits for the answer first. Rejects whenever nothing was copied, with `getText`'s own error when that is why.
 */
export async function copyFromServer(getText: () => Promise<string>): Promise<void> {
  if (typeof ClipboardItem === 'undefined') {
    await navigator.clipboard.writeText(await getText())
    return
  }
  const text = getText()
  try {
    const blob = text.then((t) => new Blob([t], { type: 'text/plain' }))
    // Handled below through `text`; this one only keeps a browser that never looks at the blob quiet.
    blob.catch(() => {})
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
  } catch (error) {
    // The server's no comes first: the clipboard only knows that it got nothing.
    await text
    throw error
  }
}
