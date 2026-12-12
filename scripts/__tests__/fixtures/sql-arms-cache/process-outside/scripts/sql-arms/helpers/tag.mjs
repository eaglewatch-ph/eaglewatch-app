import { pathToFileURL } from 'node:url'

export const tag = () => '-- guarded'

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  void process.argv
}
export const lateArgv = process.argv.length
