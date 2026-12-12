// Share a blob via the native share sheet when supported, else download it.
export async function shareOrDownload(opts: { blob: Blob; filename: string; title?: string; text?: string }): Promise<void> {
  const { blob, filename, title, text } = opts
  const nav = typeof navigator !== 'undefined' ? navigator : undefined
  try {
    if (nav && 'canShare' in nav) {
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' })
      if ((nav as Navigator).canShare?.({ files: [file] })) {
        await (nav as Navigator).share({ files: [file], title, text })
        return
      }
    }
  } catch {
    // user-cancel or share failure → fall through to download
  }
  download(blob, filename)
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = filename
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
