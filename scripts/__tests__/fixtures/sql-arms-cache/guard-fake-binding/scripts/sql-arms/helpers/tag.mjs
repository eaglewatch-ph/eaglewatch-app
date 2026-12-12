const pathToFileURL = (s) => ({ href: s })

export const tag = () => '-- guarded'

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  if (args.length > 1) process.exit(2)
}
